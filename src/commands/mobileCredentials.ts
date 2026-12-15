import { readFile, stat } from "node:fs/promises"
import { basename } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, CliErrorAction, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    CreateAppleConnectionData,
    CreateApplePushConnectionData,
    CreateFirebasePushConnectionData,
    CredentialConnectionsData,
    DeleteConnectionData,
    GqlCredentialBinding,
    GqlCredentialConnection,
    SetBindingData,
    VerifyConnectionData,
    ImportAppleSigningIdentityData,
    createAppleConnectionMutation,
    importAppleSigningIdentityMutation,
    createApplePushConnectionMutation,
    createFirebasePushConnectionMutation,
    credentialConnectionsQuery,
    deleteConnectionMutation,
    setBindingMutation,
    verifyConnectionMutation,
} from "../mobileOperations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printSuccess, printTable } from "../output.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

/**
 * `spaceboy integrations apple|apple-push|firebase-push connect|status|disconnect`:
 * the mobile credentials an agent needs, connected from the terminal instead
 * of a dashboard page. Secret values are read from a file or stdin, never
 * from an argument (arguments land in shell history and process listings),
 * and are never printed: output carries only ids, labels and status.
 */

export type CredentialProvider =
    | "APPLE"
    | "APPLE_PUSH"
    | "FIREBASE_PUSH"
    | "GOOGLE_SIGNIN"
    | "APPLE_SIGNIN"
    | "GITHUB_SIGNIN"
    | "FACEBOOK_SIGNIN"
    | "DISCORD_SIGNIN"
    | "X_SIGNIN"
    | "LINKEDIN_SIGNIN"

/** Where the person creates each credential; used in errors and help. */
const appStoreConnectKeysUrl = "https://appstoreconnect.apple.com/access/integrations/api"

// A .p8 is ~250 bytes and a service-account JSON ~2.5 KB; anything far
// larger is the wrong file, and refusing it avoids sending it anywhere.
const maxCredentialFileBytes = 64 * 1024

const issuerIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const keyIdPattern = /^[A-Z0-9]{8,12}$/
const teamIdPattern = /^[A-Z0-9]{10}$/
const p8FileNamePattern = /^AuthKey_([A-Za-z0-9]{8,12})\.p8$/

export interface ProviderSpec {
    command: string
    provider: CredentialProvider
    title: string
    description: string
    /** One line for status output when nothing is connected. */
    howToConnect: string
    /**
     * What development environments use while nothing is connected (the
     * GitHub and Google sign-in methods: Spaceboy's shared development
     * client). Shown by status; absent = nothing.
     */
    developmentFallback?: string
}

const appleSpec: ProviderSpec = {
    command: "apple",
    provider: "APPLE",
    title: "App Store Connect API key",
    description:
        "The App Store Connect API key iOS builds sign and upload with (TestFlight, under your own Apple developer account)",
    howToConnect:
        "spaceboy integrations apple connect --issuer-id <uuid> --team-id <TEAMID> --key-file AuthKey_<KEYID>.p8",
}

const applePushSpec: ProviderSpec = {
    command: "apple-push",
    provider: "APPLE_PUSH",
    title: "APNs auth key",
    description: "The APNs auth key deployed apps use to send iOS push notifications",
    howToConnect: "spaceboy integrations apple-push connect --team-id <TEAMID> --key-file AuthKey_<KEYID>.p8",
}

const firebasePushSpec: ProviderSpec = {
    command: "firebase-push",
    provider: "FIREBASE_PUSH",
    title: "Firebase service account (FCM)",
    description: "The Firebase service account deployed apps use to send Android push notifications",
    howToConnect: "spaceboy integrations firebase-push connect --service-account-file <file.json>",
}

export function registerMobileCredentialCommands(integrations: Command, program: Command): void {
    const isJson = (): boolean => program.opts<{ json?: boolean }>().json === true

    // --- apple -------------------------------------------------------------
    const apple = providerCommand(integrations, appleSpec)
    apple
        .command("connect")
        .description(
            "Connect an App Store Connect API key (Users and Access -> Integrations -> App Store Connect API; Admin role recommended). The key is checked with Apple before it is stored",
        )
        .requiredOption("--issuer-id <uuid>", "Issuer ID shown above the keys table")
        .requiredOption("--team-id <teamId>", "Apple developer Team ID (10 characters, Membership page)")
        .requiredOption("--key-file <path>", "The downloaded AuthKey_<KEYID>.p8 file, or - to read it from stdin")
        .option("--key-id <keyId>", "Key ID (default: taken from the AuthKey_<KEYID>.p8 file name)")
        .option("--label <label>", "Display label")
        .action(
            async (options: { issuerId: string; teamId: string; keyFile: string; keyId?: string; label?: string }) => {
                const issuerId = options.issuerId.trim()
                if (!issuerIdPattern.test(issuerId)) {
                    throw new CliError(
                        "--issuer-id must be the Issuer ID shown above the keys table in App Store Connect (a UUID).",
                        EXIT_USAGE,
                    )
                }
                const teamId = parseTeamId(options.teamId)
                const keyId = resolveKeyId(options.keyId, options.keyFile)
                const privateKey = await readP8(options.keyFile)
                await connect(appleSpec, isJson(), (accountId) =>
                    graphqlRequest<CreateAppleConnectionData>(createAppleConnectionMutation, {
                        input: {
                            accountId,
                            ascIssuerId: issuerId,
                            ascKeyId: keyId,
                            appleTeamId: teamId,
                            privateKey,
                            label: options.label ?? null,
                            idempotencyKey: newIdempotencyKey(),
                        },
                    }).then((data) => data.createAppleIntegrationConnection),
                )
            },
        )
    addStatusAndDisconnect(apple, appleSpec, isJson)
    apple
        .command("signing")
        .description("The distribution certificate iOS builds sign with (one per Apple connection, made by Spaceboy at the first build)")
        .command("import")
        .description(
            "Sign builds with a distribution certificate your team already has (for a team with no free certificate slot): export it with its private key from Keychain Access as a .p12. The password is asked at a hidden prompt (or read from stdin with --password-stdin), never taken as an argument",
        )
        .requiredOption("--p12-file <path>", "The exported .p12 (certificate and private key)")
        .option("--connection <connectionId>", "Which Apple connection (required when more than one is connected)")
        .option("--password-stdin", "Read the .p12 password from a pipe instead of a hidden prompt (at a terminal the hidden prompt is used anyway)")
        .action(async (options: { p12File: string; connection?: string; passwordStdin?: boolean }) => {
            const p12Base64 = (await readP12(options.p12File)).toString("base64")
            // --password-stdin is for pipes; at a terminal the password is
            // asked at the hidden prompt instead, so it is never echoed.
            const password = options.passwordStdin === true && process.stdin.isTTY !== true ? await readPasswordFromStdin() : await promptP12Password()
            const account = await resolveAccount()
            const { connections } = await listProviderConnections(account.id, "APPLE")
            const target = pickConnection(connections, options.connection, appleSpec)
            const updated = (
                await graphqlRequest<ImportAppleSigningIdentityData>(importAppleSigningIdentityMutation, {
                    input: { accountId: account.id, connectionId: target.id, p12Base64, password },
                })
            ).importAppleSigningIdentity
            if (isJson()) {
                printJson({ provider: "APPLE", connection: updated, signing: "IMPORTED" })
                return
            }
            printSuccess(`iOS builds of "${updated.label}" (${updated.id}) now sign with your certificate. The .p12 is stored with the connection and cannot be read back.`)
        })

    // --- apple-push --------------------------------------------------------
    const applePush = providerCommand(integrations, applePushSpec)
    applePush
        .command("connect")
        .description(
            "Connect an APNs auth key (Apple Developer -> Certificates, Identifiers & Profiles -> Keys, with Apple Push Notifications service enabled). Apple offers no check, so the key is only parsed",
        )
        .requiredOption("--team-id <teamId>", "Apple developer Team ID (10 characters, Membership page)")
        .requiredOption("--key-file <path>", "The downloaded AuthKey_<KEYID>.p8 file, or - to read it from stdin")
        .option("--key-id <keyId>", "Key ID (default: taken from the AuthKey_<KEYID>.p8 file name)")
        .option("--label <label>", "Display label")
        .action(async (options: { teamId: string; keyFile: string; keyId?: string; label?: string }) => {
            const teamId = parseTeamId(options.teamId)
            const keyId = resolveKeyId(options.keyId, options.keyFile)
            const privateKey = await readP8(options.keyFile)
            await connect(applePushSpec, isJson(), (accountId) =>
                graphqlRequest<CreateApplePushConnectionData>(createApplePushConnectionMutation, {
                    input: {
                        accountId,
                        appleTeamId: teamId,
                        keyId,
                        privateKey,
                        label: options.label ?? null,
                        idempotencyKey: newIdempotencyKey(),
                    },
                }).then((data) => data.createApplePushIntegrationConnection),
            )
        })
    addStatusAndDisconnect(applePush, applePushSpec, isJson)

    // --- firebase-push -----------------------------------------------------
    const firebasePush = providerCommand(integrations, firebasePushSpec)
    firebasePush
        .command("connect")
        .description(
            "Connect a Firebase service account (Firebase console -> Project settings -> Service accounts -> Generate new private key)",
        )
        .requiredOption("--service-account-file <path>", "The downloaded service-account JSON file, or - to read it from stdin")
        .option("--label <label>", "Display label")
        .action(async (options: { serviceAccountFile: string; label?: string }) => {
            const serviceAccountJson = await readServiceAccount(options.serviceAccountFile)
            await connect(firebasePushSpec, isJson(), (accountId) =>
                graphqlRequest<CreateFirebasePushConnectionData>(createFirebasePushConnectionMutation, {
                    input: {
                        accountId,
                        serviceAccountJson,
                        label: options.label ?? null,
                        idempotencyKey: newIdempotencyKey(),
                    },
                }).then((data) => data.createFirebasePushIntegrationConnection),
            )
        })
    addStatusAndDisconnect(firebasePush, firebasePushSpec, isJson)
}

function providerCommand(integrations: Command, spec: ProviderSpec): Command {
    return integrations.command(spec.command).description(`${spec.description}: connect, status, disconnect`)
}

export function addStatusAndDisconnect(command: Command, spec: ProviderSpec, isJson: () => boolean): void {
    command
        .command("status")
        .description(`Whether a ${spec.title} is connected, and which one builds and deploys use`)
        .option("--verify", "Re-check each connection with the provider first (Apple key: a live App Store Connect call)")
        .action(async (options: { verify?: boolean }) => {
            const account = await resolveAccount()
            let { connections, bindings } = await listProviderConnections(account.id, spec.provider)
            if (options.verify === true) {
                const verified: GqlCredentialConnection[] = []
                for (const connection of connections) {
                    verified.push(
                        (
                            await graphqlRequest<VerifyConnectionData>(verifyConnectionMutation, {
                                input: { accountId: account.id, connectionId: connection.id },
                            })
                        ).verifyIntegrationConnection,
                    )
                }
                connections = verified
            }
            const rows = connections.map((connection) => describeConnection(connection, bindings))
            const inUse = rows.find((row) => row.orgDefault && row.status === "CONNECTED")
            const result = {
                provider: spec.provider,
                connected: rows.some((row) => row.status === "CONNECTED"),
                inUseConnectionId: inUse?.id ?? null,
                connections: rows,
                ...(rows.length === 0 ? { next: spec.howToConnect } : {}),
                ...(rows.length === 0 && spec.developmentFallback !== undefined ? { development: spec.developmentFallback } : {}),
            }
            if (isJson()) {
                printJson(result)
                return
            }
            if (rows.length === 0) {
                if (spec.developmentFallback !== undefined) {
                    printLine(spec.developmentFallback)
                }
                printDiagnostic(`No ${spec.title} connected. Connect one: ${spec.howToConnect}`)
                return
            }
            printTable(
                ["ID", "LABEL", "STATUS", "IN USE", "DETAIL", "VERIFIED"],
                rows.map((row) => [
                    row.id,
                    row.label,
                    row.status,
                    row.orgDefault ? "org default" : row.boundProjectIds.length > 0 ? `projects: ${row.boundProjectIds.join(",")}` : "-",
                    row.failureReason ?? row.detail ?? "-",
                    formatInstant(row.verifiedAt),
                ]),
            )
        })

    command
        .command("disconnect")
        .description(
            `Remove a stored ${spec.title}. Builds and deploys stop using it; keep the original file, Apple and Google let you download a key only once`,
        )
        .option("--connection <connectionId>", "Which connection (required when more than one is connected)")
        .option("--yes", "Confirm the removal (required)")
        .action(async (options: { connection?: string; yes?: boolean }) => {
            const account = await resolveAccount()
            const { connections } = await listProviderConnections(account.id, spec.provider)
            let target: GqlCredentialConnection | undefined
            if (options.connection !== undefined) {
                target = connections.find((connection) => connection.id === options.connection)
                if (target === undefined) {
                    throw new CliError(
                        `No ${spec.title} connection ${options.connection} in this organization.`,
                        EXIT_FAILURE,
                    )
                }
            } else if (connections.length === 1) {
                target = connections[0]
            } else if (connections.length === 0) {
                throw new CliError(`No ${spec.title} is connected; nothing to disconnect.`, EXIT_FAILURE)
            } else {
                throw new CliError(
                    `${String(connections.length)} ${spec.title} connections exist (${connections
                        .map((connection) => connection.id)
                        .join(", ")}); choose one with --connection <id>.`,
                    EXIT_USAGE,
                )
            }
            if (options.yes !== true) {
                throw new CliError(
                    `Disconnecting removes the stored ${spec.title} "${target!.label}" (${target!.id}). Re-run with --yes to confirm.`,
                    EXIT_USAGE,
                    undefined,
                    {
                        kind: "run_command",
                        value: `spaceboy integrations ${spec.command} disconnect --connection ${target!.id} --yes`,
                    },
                )
            }
            const deleted = (
                await graphqlRequest<DeleteConnectionData>(deleteConnectionMutation, {
                    input: { accountId: account.id, connectionId: target!.id },
                })
            ).deleteIntegrationConnection
            const isSignin = spec.command.startsWith("signin ")
            const note = isSignin ? signinDisconnectNote(spec) : spec.provider === "APPLE" ? appleDisconnectNote : undefined
            if (isJson()) {
                printJson({
                    provider: spec.provider,
                    disconnected: deleted,
                    ...(isSignin ? { takesEffect: "next_deploy" } : {}),
                    ...(note !== undefined ? { note } : {}),
                })
                return
            }
            printSuccess(`Disconnected ${spec.title} "${deleted.label}" (${deleted.id}).`)
            if (note !== undefined) {
                printDiagnostic(note)
            }
        })
}

/**
 * Disconnecting Apple destroys Spaceboy's stored keys and never touches the
 * person's Apple team: the distribution certificate builds signed with
 * stays theirs.
 */
export const appleDisconnectNote =
    "Spaceboy deleted its copies of the App Store Connect key and of the distribution signing key it kept for your builds. "
    + "The certificate on your Apple team is untouched: Spaceboy never revokes anything at Apple. "
    + "Revoke it at https://developer.apple.com/account/resources/certificates/list if nothing else uses it."

/**
 * What a sign-in disconnect does and does not do. The credentials are
 * written into each environment's configuration at deploy time, so apps
 * already deployed keep using them until they are redeployed; nothing is
 * revoked at the provider.
 */
export function signinDisconnectNote(spec: ProviderSpec): string {
    return (
        "This does not take effect in deployed apps until they are redeployed: they keep signing users in with this client until then. " +
        "To stop it now, delete or rotate the client at the provider. " +
        `While repobot.deploy.json authMethods (or the Sign-in methods page) still lists this method, the next production deploy will be refused. Remove the method, or reconnect: ${spec.howToConnect}`
    )
}

/**
 * Creates the connection, then makes it the organization default. The
 * server only auto-binds an organization's *first* connection for a
 * provider, so without this a replacement key (rotation, a new team) would
 * be stored but never used.
 */
export async function connect(
    spec: ProviderSpec,
    json: boolean,
    create: (accountId: string) => Promise<GqlCredentialConnection>,
): Promise<void> {
    const account = await resolveAccount()
    const before = await listProviderConnections(account.id, spec.provider)
    let connection: GqlCredentialConnection
    try {
        connection = await create(account.id)
    } catch (error) {
        throw withKeyRejectionCode(error)
    }
    const after = await listProviderConnections(account.id, spec.provider)
    const orgDefault = after.bindings.find((binding) => binding.projectId === null && binding.posture === null)
    if (orgDefault !== undefined && orgDefault.connectionId !== connection.id) {
        await graphqlRequest<SetBindingData>(setBindingMutation, {
            input: {
                accountId: account.id,
                provider: spec.provider,
                projectId: null,
                posture: null,
                connectionId: connection.id,
                idempotencyKey: newIdempotencyKey(),
            },
        })
    }
    const overriddenBy = after.bindings.filter(
        (binding) => (binding.projectId !== null || binding.posture !== null) && binding.connectionId !== connection.id,
    )
    const previous = before.connections.filter((existing) => existing.id !== connection.id)
    const result = {
        provider: spec.provider,
        connection,
        orgDefault: true,
        previousConnectionIds: previous.map((existing) => existing.id),
        overridingBindings: overriddenBy,
    }
    if (json) {
        printJson(result)
        return
    }
    printSuccess(`Connected ${spec.title} "${connection.label}" (${connection.id}); it is the organization default.`)
    if (previous.length > 0) {
        printDiagnostic(
            `Previous connection(s) kept but no longer the default: ${previous
                .map((existing) => existing.id)
                .join(", ")}. Remove with: spaceboy integrations ${spec.command} disconnect --connection <id> --yes`,
        )
    }
    if (overriddenBy.length > 0) {
        printDiagnostic(
            `Project-level routing still points elsewhere for: ${overriddenBy
                .map((binding) => binding.projectId ?? `posture ${binding.posture ?? "any"}`)
                .join(", ")}.`,
        )
    }
}

/** Maps App Store Connect's refusal reason onto the --json error code. */
function withKeyRejectionCode(error: unknown): unknown {
    if (!(error instanceof CliError)) {
        return error
    }
    const reason = (error.details as { appleKeyRejection?: string } | undefined)?.appleKeyRejection
    if (reason === undefined) {
        return error
    }
    const action: CliErrorAction | undefined =
        reason === "INSUFFICIENT_ACCESS" || reason === "INVALID_KEY"
            ? { kind: "open_url", value: appStoreConnectKeysUrl }
            : undefined
    return new CliError(error.message, error.exitCode, reason, action, error.details)
}

async function listProviderConnections(
    accountId: string,
    provider: CredentialProvider,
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

function describeConnection(connection: GqlCredentialConnection, bindings: GqlCredentialBinding[]) {
    const own = bindings.filter((binding) => binding.connectionId === connection.id)
    return {
        ...connection,
        orgDefault: own.some((binding) => binding.projectId === null && binding.posture === null),
        boundProjectIds: own.flatMap((binding) => (binding.projectId === null ? [] : [binding.projectId])),
    }
}

export function parseTeamId(raw: string): string {
    const teamId = raw.trim().toUpperCase()
    if (!teamIdPattern.test(teamId)) {
        throw new CliError(
            "--team-id must be your 10-character Apple developer Team ID (developer.apple.com -> Account -> Membership details).",
            EXIT_USAGE,
        )
    }
    return teamId
}

/**
 * The Key ID is in the file Apple names the download after
 * (AuthKey_<KEYID>.p8). Taking it from there removes a common typo; when
 * both are given they must agree, which catches pairing a Key ID with the
 * wrong .p8 before anything leaves the machine.
 */
export function resolveKeyId(explicit: string | undefined, keyFile: string): string {
    const fromName = keyFile === "-" ? undefined : basename(keyFile).match(p8FileNamePattern)?.[1]?.toUpperCase()
    const keyId = explicit?.trim().toUpperCase() ?? fromName
    if (keyId === undefined) {
        throw new CliError(
            "Pass --key-id <KEYID> (it could not be taken from the file name; Apple names the download AuthKey_<KEYID>.p8).",
            EXIT_USAGE,
        )
    }
    if (!keyIdPattern.test(keyId)) {
        throw new CliError(`--key-id "${keyId}" is not an Apple Key ID (8-12 letters and digits, e.g. 2X9R4HXF34).`, EXIT_USAGE)
    }
    if (fromName !== undefined && fromName !== keyId) {
        throw new CliError(
            `--key-id ${keyId} does not match the key file ${basename(keyFile)} (Key ID ${fromName}). Use the .p8 downloaded for that key.`,
            EXIT_USAGE,
        )
    }
    return keyId
}

export async function readP8(path: string): Promise<string> {
    const contents = await readCredentialFile(path, "--key-file")
    if (!/-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----/.test(contents)) {
        throw new CliError(
            `${path === "-" ? "stdin" : basename(path)} is not a .p8 private key (expected the BEGIN/END PRIVATE KEY lines of the file Apple let you download once).`,
            EXIT_USAGE,
        )
    }
    return contents
}

async function readServiceAccount(path: string): Promise<string> {
    const contents = await readCredentialFile(path, "--service-account-file")
    let parsed: { type?: unknown; project_id?: unknown; client_email?: unknown; private_key?: unknown }
    try {
        parsed = JSON.parse(contents) as typeof parsed
    } catch {
        throw new CliError(
            `${path === "-" ? "stdin" : basename(path)} is not JSON. Use the file from Firebase console -> Project settings -> Service accounts -> Generate new private key.`,
            EXIT_USAGE,
        )
    }
    if (
        parsed.type !== "service_account"
        || typeof parsed.project_id !== "string"
        || typeof parsed.client_email !== "string"
        || typeof parsed.private_key !== "string"
    ) {
        throw new CliError(
            "The JSON is not a service-account key (needs type service_account, project_id, client_email and private_key). Generate a new private key in Firebase console -> Project settings -> Service accounts.",
            EXIT_USAGE,
        )
    }
    return contents
}

/** Reads a credential from a file or stdin ("-"); never echoes it. */
export async function readCredentialFile(path: string, flag: string): Promise<string> {
    if (path === "-") {
        if (process.stdin.isTTY) {
            throw new CliError(`${flag} - reads the file from stdin; pipe it in (e.g. < AuthKey_ABC123DEFG.p8).`, EXIT_USAGE)
        }
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of process.stdin) {
            const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
            size += buffer.length
            if (size > maxCredentialFileBytes) {
                throw new CliError(`stdin is larger than any ${flag} should be; nothing was sent.`, EXIT_USAGE)
            }
            chunks.push(buffer)
        }
        return Buffer.concat(chunks).toString("utf8").trim()
    }
    let size: number
    try {
        size = (await stat(path)).size
    } catch {
        throw new CliError(`${flag}: no file at ${path}.`, EXIT_USAGE)
    }
    if (size > maxCredentialFileBytes) {
        throw new CliError(`${flag}: ${basename(path)} is larger than any key file should be; nothing was sent.`, EXIT_USAGE)
    }
    return (await readFile(path, "utf8")).trim()
}

const maxP12Bytes = 64 * 1024

async function readP12(path: string): Promise<Buffer> {
    let size: number
    try {
        size = (await stat(path)).size
    } catch {
        throw new CliError(`--p12-file: no file at ${path}.`, EXIT_USAGE)
    }
    if (size > maxP12Bytes) {
        throw new CliError(`--p12-file: ${basename(path)} is larger than any certificate export; nothing was sent.`, EXIT_USAGE)
    }
    return readFile(path)
}

async function readPasswordFromStdin(): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer))
    }
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "")
}

/** A hidden prompt at a terminal: nothing typed or pasted is echoed. */
function promptP12Password(): Promise<string> {
    const stdin = process.stdin
    if (!stdin.isTTY) {
        throw new CliError("No terminal for the hidden password prompt: pipe the password in with --password-stdin.", EXIT_USAGE)
    }
    process.stderr.write(".p12 password (input hidden): ")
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
            }
        }
        stdin.on("data", onData)
    })
}

function pickConnection(connections: GqlCredentialConnection[], connectionId: string | undefined, spec: ProviderSpec): GqlCredentialConnection {
    if (connectionId !== undefined) {
        const found = connections.find((connection) => connection.id === connectionId)
        if (found === undefined) {
            throw new CliError(`No ${spec.title} connection ${connectionId} in this organization.`, EXIT_FAILURE)
        }
        return found
    }
    if (connections.length === 1) {
        return connections[0]!
    }
    if (connections.length === 0) {
        throw new CliError(`No ${spec.title} is connected. Connect one: ${spec.howToConnect}`, EXIT_FAILURE)
    }
    throw new CliError(
        `${String(connections.length)} ${spec.title} connections exist (${connections.map((connection) => connection.id).join(", ")}); choose one with --connection <id>.`,
        EXIT_USAGE,
    )
}
