import { readFile, stat } from "node:fs/promises"
import { basename } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    CredentialConnectionsData,
    DeleteConnectionData,
    GqlCredentialBinding,
    GqlCredentialConnection,
    SetBindingData,
    credentialConnectionsQuery,
    deleteConnectionMutation,
    setBindingMutation,
} from "../mobileOperations.js"
import { formatInstant, printDiagnostic, printJson, printSuccess, printTable } from "../output.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

/**
 * `spaceboy integrations elevenlabs connect|status|disconnect`: bring your
 * own ElevenLabs key. The same organization connection the ElevenLabs card
 * on the Integrations page creates (createElevenLabsIntegrationConnection);
 * deploys of AI-capability projects then run speech on it
 * (ELEVENLABS_MODE=elevenlabs + ELEVENLABS_API_KEY) from their next deploy
 * instead of the platform's AI gateway.
 *
 * The key is read from a file (--key-file), from stdin when piped, or from
 * a hidden prompt at a terminal. No option takes the key itself (arguments
 * land in shell history and process listings); it is never echoed or
 * printed, and an error that repeats it is redacted. The API returns only
 * the label and the last four characters.
 */

const provider = "ELEVENLABS"
// The server's format check: ElevenLabs keys are sk_ + letters and digits
// (OpenAI's are sk-, with a hyphen).
const keyPattern = /^sk_[A-Za-z0-9]{20,}$/
const elevenLabsKeysUrl = "https://elevenlabs.io/app/settings/api-keys"
const maxKeyBytes = 4 * 1024
const connectCommand = "spaceboy integrations elevenlabs connect"

const createElevenLabsConnectionMutation = `
  mutation CliCreateElevenLabsConnection($input: CreateElevenLabsIntegrationConnectionInput!) {
    createElevenLabsIntegrationConnection(input: $input) { id provider label status detail failureReason verifiedAt createdTime }
  }
`
interface CreateElevenLabsConnectionData {
    createElevenLabsIntegrationConnection: GqlCredentialConnection
}

export function registerElevenLabsCommands(integrations: Command, program: Command): void {
    const isJson = (): boolean => program.opts<{ json?: boolean }>().json === true
    const elevenlabs = integrations
        .command("elevenlabs")
        .description(
            "Your own ElevenLabs key for speech (text-to-speech, speech-to-text); without one, AI apps use the platform's AI gateway on credits: connect, status, disconnect",
        )

    elevenlabs
        .command("connect")
        .description(
            `Connect an ElevenLabs API key (${elevenLabsKeysUrl}). Pass --key-file, pipe it on stdin, or type it at the hidden prompt; it is never taken as an argument. It becomes the organization default; deploys use it from their next deploy`,
        )
        .option("--key-file <path>", "A file holding only the key")
        .option("--label <label>", "Display label (default: ElevenLabs key ...<last 4>)")
        .action(async (options: { keyFile?: string; label?: string }) => {
            const apiKey = options.keyFile !== undefined ? await readKeyFile(options.keyFile) : await readKeyFromStdin()
            if (!keyPattern.test(apiKey)) {
                throw new CliError(
                    `That is not an ElevenLabs API key (expected sk_ followed by letters and digits, from ${elevenLabsKeysUrl}; OpenAI keys start sk- and are not accepted). Nothing was sent.`,
                    EXIT_USAGE,
                )
            }
            const account = await resolveAccount()
            const before = await listElevenLabs(account.id)
            let connection: GqlCredentialConnection
            try {
                connection = (
                    await graphqlRequest<CreateElevenLabsConnectionData>(createElevenLabsConnectionMutation, {
                        input: {
                            accountId: account.id,
                            apiKey,
                            label: options.label ?? null,
                            idempotencyKey: newIdempotencyKey(),
                        },
                    })
                ).createElevenLabsIntegrationConnection
            } catch (error) {
                throw redacted(error, apiKey)
            }
            // The server binds only an organization's first connection by
            // itself; a replacement key is made the default here, or it
            // would be stored but never used.
            const after = await listElevenLabs(account.id)
            const orgDefault = after.bindings.find((binding) => binding.projectId === null && binding.posture === null)
            if (orgDefault === undefined || orgDefault.connectionId !== connection.id) {
                await graphqlRequest<SetBindingData>(setBindingMutation, {
                    input: {
                        accountId: account.id,
                        provider,
                        projectId: null,
                        posture: null,
                        connectionId: connection.id,
                        idempotencyKey: newIdempotencyKey(),
                    },
                })
            }
            const previous = before.connections.filter((existing) => existing.id !== connection.id)
            const overriddenBy = after.bindings.filter(
                (binding) => (binding.projectId !== null || binding.posture !== null) && binding.connectionId !== connection.id,
            )
            if (isJson()) {
                printJson({
                    provider,
                    connection,
                    orgDefault: true,
                    previousConnectionIds: previous.map((existing) => existing.id),
                    overridingBindings: overriddenBy,
                })
                return
            }
            printSuccess(
                `Connected ElevenLabs "${connection.label}" (${connection.id}); it is the organization default. AI apps use it from their next deploy.`,
            )
            printDiagnostic(
                "ElevenLabs offers no cheap key check, so a wrong key shows up as an ElevenLabs error on the app's first speech request.",
            )
            if (previous.length > 0) {
                printDiagnostic(
                    `Previous connection(s) kept but no longer the default: ${previous
                        .map((existing) => existing.id)
                        .join(", ")}. Remove with: spaceboy integrations elevenlabs disconnect --connection <id> --yes`,
                )
            }
            if (overriddenBy.length > 0) {
                printDiagnostic(
                    `Project-level routing still points elsewhere for: ${overriddenBy
                        .map((binding) => binding.projectId ?? `posture ${binding.posture ?? "any"}`)
                        .join(", ")}.`,
                )
            }
        })

    elevenlabs
        .command("status")
        .description("Whether an ElevenLabs key is connected and which one deploys use (never the key itself)")
        .action(async () => {
            const account = await resolveAccount()
            const { connections, bindings } = await listElevenLabs(account.id)
            const rows = connections.map((connection) => {
                const own = bindings.filter((binding) => binding.connectionId === connection.id)
                return {
                    ...connection,
                    orgDefault: own.some((binding) => binding.projectId === null && binding.posture === null),
                    boundProjectIds: own.flatMap((binding) => (binding.projectId === null ? [] : [binding.projectId])),
                }
            })
            const inUse = rows.find((row) => row.orgDefault && row.status === "CONNECTED")
            if (isJson()) {
                printJson({
                    provider,
                    connected: rows.some((row) => row.status === "CONNECTED"),
                    inUseConnectionId: inUse?.id ?? null,
                    connections: rows,
                    ...(rows.length === 0 ? { next: connectCommand } : {}),
                })
                return
            }
            if (rows.length === 0) {
                printDiagnostic(
                    `No ElevenLabs key connected: AI apps run speech through the platform's AI gateway on credits. Use your own: ${connectCommand}`,
                )
                return
            }
            printTable(
                ["ID", "LABEL", "STATUS", "IN USE", "DETAIL", "CREATED"],
                rows.map((row) => [
                    row.id,
                    row.label,
                    row.status,
                    row.orgDefault ? "org default" : row.boundProjectIds.length > 0 ? `projects: ${row.boundProjectIds.join(",")}` : "-",
                    row.failureReason ?? row.detail ?? "-",
                    formatInstant(row.createdTime),
                ]),
            )
        })

    elevenlabs
        .command("disconnect")
        .description(
            "Remove a stored ElevenLabs key. AI apps fall back to the platform's AI gateway (on credits) from their next deploy",
        )
        .option("--connection <connectionId>", "Which connection (required when more than one is connected)")
        .option("--yes", "Confirm the removal (required)")
        .action(async (options: { connection?: string; yes?: boolean }) => {
            const account = await resolveAccount()
            const { connections } = await listElevenLabs(account.id)
            let target: GqlCredentialConnection | undefined
            if (options.connection !== undefined) {
                target = connections.find((connection) => connection.id === options.connection)
                if (target === undefined) {
                    throw new CliError(`No ElevenLabs connection ${options.connection} in this organization.`, EXIT_FAILURE)
                }
            } else if (connections.length === 1) {
                target = connections[0]
            } else if (connections.length === 0) {
                throw new CliError("No ElevenLabs key is connected; nothing to disconnect.", EXIT_FAILURE)
            } else {
                throw new CliError(
                    `${String(connections.length)} ElevenLabs connections exist (${connections
                        .map((connection) => connection.id)
                        .join(", ")}); choose one with --connection <id>.`,
                    EXIT_USAGE,
                )
            }
            if (options.yes !== true) {
                throw new CliError(
                    `Disconnecting removes the stored ElevenLabs key "${target!.label}" (${target!.id}). Re-run with --yes to confirm.`,
                    EXIT_USAGE,
                    undefined,
                    { kind: "run_command", value: `spaceboy integrations elevenlabs disconnect --connection ${target!.id} --yes` },
                )
            }
            const deleted = (
                await graphqlRequest<DeleteConnectionData>(deleteConnectionMutation, {
                    input: { accountId: account.id, connectionId: target!.id },
                })
            ).deleteIntegrationConnection
            if (isJson()) {
                printJson({ provider, disconnected: deleted })
                return
            }
            printSuccess(`Disconnected ElevenLabs "${deleted.label}" (${deleted.id}).`)
        })
}

async function listElevenLabs(
    accountId: string,
): Promise<{ connections: GqlCredentialConnection[]; bindings: GqlCredentialBinding[] }> {
    const data = await graphqlRequest<CredentialConnectionsData>(credentialConnectionsQuery, {
        input: { accountId },
        bindingsInput: { accountId },
    })
    return {
        connections: data.integrationConnections.filter((connection) => connection.provider === provider),
        bindings: data.integrationBindings.filter((binding) => binding.provider === provider),
    }
}

/** Strips the key from an error before it can be printed. */
function redacted(error: unknown, apiKey: string): unknown {
    if (!(error instanceof CliError)) {
        return error instanceof Error && error.message.includes(apiKey)
            ? new CliError(error.message.split(apiKey).join("[redacted]"), EXIT_FAILURE)
            : error
    }
    const message = error.message.split(apiKey).join("[redacted]")
    const details =
        error.details === undefined
            ? undefined
            : (JSON.parse(JSON.stringify(error.details).split(apiKey).join("[redacted]")) as unknown)
    return new CliError(message, error.exitCode, error.apiCode, error.action, details)
}

async function readKeyFile(path: string): Promise<string> {
    let size: number
    try {
        size = (await stat(path)).size
    } catch {
        throw new CliError(`--key-file: no file at ${path}.`, EXIT_USAGE)
    }
    if (size > maxKeyBytes) {
        throw new CliError(`--key-file: ${basename(path)} is larger than any ElevenLabs key; nothing was sent.`, EXIT_USAGE)
    }
    return (await readFile(path, "utf8")).trim()
}

/**
 * The key from stdin when piped (`printf %s "$KEY" | spaceboy ...`), or a
 * hidden prompt at a terminal: nothing typed or pasted is echoed.
 */
async function readKeyFromStdin(): Promise<string> {
    if (process.stdin.isTTY) {
        return (await promptHidden("ElevenLabs API key (input hidden): ")).trim()
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of process.stdin) {
        const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
        size += buffer.length
        if (size > maxKeyBytes) {
            throw new CliError("stdin is larger than any ElevenLabs key; nothing was sent.", EXIT_USAGE)
        }
        chunks.push(buffer)
    }
    const key = Buffer.concat(chunks).toString("utf8").trim()
    if (key.length === 0) {
        throw new CliError(
            `No key on stdin. Pass --key-file <path>, pipe it in (printf %s "$ELEVENLABS_API_KEY" | ${connectCommand}), or run the command in a terminal to type it at a hidden prompt.`,
            EXIT_USAGE,
        )
    }
    return key
}

function promptHidden(question: string): Promise<string> {
    const stdin = process.stdin
    process.stderr.write(question)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding("utf8")
    return new Promise((resolve, reject) => {
        let value = ""
        const finish = (error?: CliError): void => {
            stdin.removeListener("data", onData)
            stdin.setRawMode(false)
            stdin.pause()
            process.stderr.write("\n")
            if (error !== undefined) {
                reject(error)
            } else {
                resolve(value)
            }
        }
        const onData = (chunk: string): void => {
            for (const character of chunk) {
                if (character === "\r" || character === "\n" || character === "\u0004") {
                    finish()
                    return
                }
                if (character === "\u0003") {
                    finish(new CliError("Cancelled; nothing was sent.", EXIT_USAGE))
                    return
                }
                if (character === "\u007f" || character === "\b") {
                    value = value.slice(0, -1)
                } else if (character >= " ") {
                    value += character
                }
                if (value.length > maxKeyBytes) {
                    finish(new CliError("That is longer than any ElevenLabs key; nothing was sent.", EXIT_USAGE))
                    return
                }
            }
        }
        stdin.on("data", onData)
    })
}
