import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { withPublicationHint } from "../publication.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    DeleteProjectSecretData,
    GqlProjectSecret,
    GqlProjectSecretValueChange,
    GqlProjectSecretWritePayload,
    ProjectSecretsData,
    ProjectSecretsDoctorData,
    RequestDeployData,
    SetProjectSecretValueData,
    UnsetProjectSecretValueData,
    deleteProjectSecretMutation,
    projectSecretsDoctorQuery,
    projectSecretsWithEnvironmentsQuery,
    requestDeployMutation,
    setProjectSecretValueMutation,
    unsetProjectSecretValueMutation,
} from "../operations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printSuccess, printTable } from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"
import { deployNotices, printDeployNotices, waitForDeploy } from "./deploy.js"

const projectOptionHelp = "Project id (default: the folder's `spaceboy init` link)"
const environmentOptionHelp =
    "Where the value goes, repeatable: development / production (every environment of that class, teammates' and future ones included), " +
    "an environment id (that one only, an exception to its class; see `spaceboy environments list`), or all. " +
    "Resolution per environment: its id, then its class, then all. Default: all once the project is published, otherwise development"

/** The documented cap on one value (the server enforces the same). */
export const SECRET_VALUE_MAX_LENGTH = 8192

/**
 * Custom secrets: named values (third-party API keys and other settings)
 * staged into a project's deployed environments as environment variables,
 * byte for byte. One name can hold a different value per environment (a test
 * key in development, a live key in production). Values are write-only: the
 * API never returns them, only a short fingerprint to compare.
 */
export function registerSecretsCommands(program: Command): void {
    const secrets = program
        .command("secrets")
        .description(
            "Manage a project's custom secrets: env vars staged into deployed environments, one value per environment, write-only. " +
                "Development needs no publishing; production needs a published project (`spaceboy billing publish`)",
        )

    secrets
        .command("list", { isDefault: true })
        .description(
            "List secret names per environment: set or not, where the value comes from (its own, its class, all), a fingerprint (a keyed hash: equal within a project means equal values) and when it changed. Never values",
        )
        .option("--project <projectId>", projectOptionHelp)
        .action(async (options: { project: string }) => {
            options.project = requireProjectId(options.project)
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const list = await listSecrets(account.id, options.project)
            if (json) {
                printJson(list)
                return
            }
            if (list.length === 0) {
                printDiagnostic(
                    "No secrets yet. Add one (value on stdin): printf %s \"$VALUE\" | spaceboy secrets set NAME --project <id> --environment development",
                )
                return
            }
            printSecrets(list)
        })

    secrets
        .command("set <name>")
        .description(
            "Set a secret's value, creating the name if needed. With --environment: only what is named (others keep their values). " +
                "The value is read from stdin (a hidden prompt on a terminal); it is never printed. Leading and trailing whitespace is trimmed unless --no-trim",
        )
        .option("--project <projectId>", projectOptionHelp)
        .option("--environment <environment...>", environmentOptionHelp)
        .option("--value <value>", "The value on the command line (lands in shell history; prefer stdin)")
        .option("--no-trim", "Keep leading and trailing whitespace (by default it is trimmed: a pasted trailing space or line break breaks most keys). Inner line breaks are always kept")
        .option("--deploy", "Redeploy each environment that needs it so the value takes effect now")
        .action(
            async (
                name: string,
                options: { project: string; environment?: string[]; value?: string; trim?: boolean; deploy?: boolean },
            ) => {
                options.project = requireProjectId(options.project)
                const json = program.opts<{ json?: boolean }>().json === true
                if (options.value !== undefined) {
                    printDiagnostic("Note: --value puts the secret in your shell history; pipe it on stdin instead.")
                }
                const trim = options.trim !== false
                const value = options.value ?? (await readSecretValue(name))
                assertCarriable(trim ? value.trim() : value)
                const account = await resolveAccount()
                const payload = await withPublicationHint("Production secrets", options.project, async () =>
                    (
                        await graphqlRequest<SetProjectSecretValueData>(setProjectSecretValueMutation, {
                            input: {
                                accountId: account.id,
                                projectId: options.project,
                                name,
                                value,
                                environments: options.environment ?? null,
                                trim,
                                idempotencyKey: newIdempotencyKey(),
                            },
                        })
                    ).setProjectSecretValue,
                )
                await reportWrite(name, options.project, payload, { json, deploy: options.deploy === true })
            },
        )

    secrets
        .command("unset <name>")
        .description("Unset a secret on what is named (others keep theirs); without --environment (or with all), delete it everywhere")
        .option("--project <projectId>", projectOptionHelp)
        .option("--environment <environment...>", "development / production (the whole class), environment ids, or all; repeatable")
        .option("--deploy", "Redeploy each environment that needs it so the change takes effect now")
        .action(async (name: string, options: { project: string; environment?: string[]; deploy?: boolean }) => {
            options.project = requireProjectId(options.project)
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const payload = (
                await graphqlRequest<UnsetProjectSecretValueData>(unsetProjectSecretValueMutation, {
                    input: {
                        accountId: account.id,
                        projectId: options.project,
                        name,
                        environments: options.environment ?? null,
                    },
                })
            ).unsetProjectSecretValue
            await reportWrite(name, options.project, payload, { json, deploy: options.deploy === true })
        })

    secrets
        .command("delete <name>")
        .description("Delete a secret on every environment (same as `secrets unset NAME`); environments stop receiving it on their next deploy")
        .option("--project <projectId>", projectOptionHelp)
        .action(async (name: string, options: { project: string }) => {
            options.project = requireProjectId(options.project)
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const existing = (await listSecrets(account.id, options.project)).find(
                (secret) => secret.name === name,
            )
            if (existing === undefined) {
                throw new CliError(`No secret named ${name} on project ${options.project}.`)
            }
            const deleted = (
                await graphqlRequest<DeleteProjectSecretData>(deleteProjectSecretMutation, {
                    input: { accountId: account.id, projectId: options.project, secretId: existing.id },
                })
            ).deleteProjectSecret
            if (json) {
                printJson(deleted)
            } else {
                printSuccess(`Deleted ${deleted.name}.`)
            }
            printDiagnostic(
                "Applies to each environment on its next successful deploy (spaceboy deploy, or spaceboy push), even one with no code change; running functions keep the old value until then.",
            )
        })

    secrets
        .command("doctor")
        .description(
            "Check secrets per environment: names the project's env.manifest.json declares that are missing, which names hold the same or different values (by fingerprint), " +
                "values to re-set, and development environments that receive production's credential. Exit 1 when something declared is missing",
        )
        .option("--project <projectId>", projectOptionHelp)
        .action(async (options: { project: string }) => {
            options.project = requireProjectId(options.project)
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const report = (
                await graphqlRequest<ProjectSecretsDoctorData>(projectSecretsDoctorQuery, {
                    input: { accountId: account.id, projectId: options.project },
                })
            ).projectSecretsDoctor
            const missing = report.environments.flatMap((environment) =>
                environment.missing.map((name) => ({ environment: environment.environmentName, environmentId: environment.environmentId, name })),
            )
            if (!json) {
                printLine(
                    report.manifestFound
                        ? `env.manifest.json declares ${report.declaredNames.length} secret${report.declaredNames.length === 1 ? "" : "s"} the project provides: ${report.declaredNames.join(", ") || "none"}.`
                        : "No env.manifest.json in the project's repository: only comparing environments.",
                )
                for (const environment of report.environments) {
                    const target = environment.target.toLowerCase()
                    printLine(
                        `${environment.environmentName} (${target}, ${environment.environmentId}): ` +
                            (environment.missing.length > 0 ? `MISSING ${environment.missing.join(", ")}` : "nothing declared is missing") +
                            (environment.unsetHere.length > 0 ? `; set elsewhere but not here: ${environment.unsetHere.join(", ")}` : ""),
                    )
                }
                for (const warning of report.warnings ?? []) {
                    printLine(`WARNING ${warning.message}`)
                }
                if (report.secrets.length > 0) {
                    printTable(
                        ["NAME", "VALUES", ...report.environments.map((environment) => environment.environmentName.toUpperCase())],
                        report.secrets.map((secret) => [
                            secret.name,
                            secret.sameEverywhere ? "same" : "differ",
                            ...report.environments.map((environment) => {
                                const state = secret.environments.find((candidate) => candidate.environmentId === environment.environmentId)
                                return state?.isSet === true ? (state.fingerprint ?? "set") : "-"
                            }),
                        ]),
                    )
                }
            }
            if (missing.length > 0) {
                throw new CliError(
                    `${missing.length} declared secret${missing.length === 1 ? " is" : "s are"} missing: ${missing.map((entry) => `${entry.name} on ${entry.environment}`).join("; ")}. ` +
                        `Set each with: printf %s "$VALUE" | spaceboy secrets set NAME --project ${options.project} --environment <id>`,
                    EXIT_FAILURE,
                    "SECRETS_MISSING",
                    undefined,
                    json ? report : undefined,
                )
            }
            if (json) {
                printJson(report)
            } else {
                printSuccess("Every declared secret is set where it is declared.")
            }
        })
}

async function listSecrets(accountId: string, projectId: string): Promise<GqlProjectSecret[]> {
    const data = await graphqlRequest<ProjectSecretsData>(projectSecretsWithEnvironmentsQuery, {
        input: { accountId, projectId },
    })
    return data.projectSecrets
}

function printSecrets(list: GqlProjectSecret[]): void {
    printTable(
        ["NAME", "ENVIRONMENT", "TARGET", "SET", "FINGERPRINT", "UPDATED"],
        list.flatMap((secret) =>
            (secret.environments ?? []).length === 0
                ? [[secret.name, secret.environmentIds === null ? "all" : secret.environmentIds.join(","), "-", "yes", "-", formatInstant(secret.updatedTime)]]
                : secret.environments!.map((state) => [
                      secret.name,
                      `${state.environmentName} (${state.environmentId})`,
                      state.target.toLowerCase(),
                      state.isSet ? sourceLabel(state.source, state.target) : "no",
                      state.fingerprint ?? "-",
                      formatInstant(state.updatedTime),
                  ]),
        ),
    )
}

function sourceLabel(source: string, target: string): string {
    if (source === "PROJECT") {
        return "yes (all)"
    }
    if (source === "CLASS") {
        return `yes (${target.toLowerCase()})`
    }
    return "yes (this one)"
}

/** Where a write went, in words. */
export function describeScope(payload: GqlProjectSecretWritePayload): string {
    if (payload.allEnvironments) {
        return " on every environment of the project (and ones created later)"
    }
    const classes = (payload.classes ?? []).map((environmentClass) => `every ${environmentClass.toLowerCase()} environment (and ones created later)`)
    return classes.length > 0 ? ` on ${classes.join(" and ")}` : ""
}

/** What changed per environment, whether a redeploy is needed, and (--deploy) the redeploys. */
async function reportWrite(
    name: string,
    projectId: string,
    payload: GqlProjectSecretWritePayload,
    options: { json: boolean; deploy: boolean },
): Promise<void> {
    const needing = payload.changes.filter((change) => change.redeployNeeded)
    const targets = [...new Set(needing.map((change) => change.target))]
    const redeploy = targets.map((target) => ({
        target: target.toLowerCase(),
        command: `spaceboy deploy --project ${projectId} --target ${target.toLowerCase()}`,
    }))
    const deploys: { target: string; deployId: string; status: string }[] = []
    if (options.deploy) {
        for (const target of targets) {
            const deploy = (
                await graphqlRequest<RequestDeployData>(requestDeployMutation, {
                    input: { projectId, target, idempotencyKey: newIdempotencyKey() },
                })
            ).userDidRequestEnvironmentDeploy
            const finished = await waitForDeploy(deploy.id, 30)
            deploys.push({ target: target.toLowerCase(), deployId: finished.id, status: finished.status })
            if (!options.json) {
                printDeployNotices(await deployNotices(finished.id))
            }
        }
    }
    if (options.json) {
        printJson({ ...payload, redeploy: options.deploy ? [] : redeploy, ...(options.deploy ? { deploys } : {}) })
    } else {
        const verb = payload.deleted ? "Deleted" : payload.created ? "Created" : "Updated"
        printSuccess(
            `${verb} ${name}${describeScope(payload)}${payload.changes.length === 0 ? " (no such environment yet; it applies to each one created later)" : ":"}`,
        )
        for (const change of payload.changes) {
            printLine(`  ${describeChange(change)}`)
        }
        if (payload.defaultedToDevelopment) {
            printDiagnostic(
                "Stored for development only: this project is not published yet, so the value will not reach production when it goes live. " +
                    `Set production's value with --environment production, or the same value everywhere with --environment all.`,
            )
        }
        for (const deploy of deploys) {
            printLine(`  Redeployed ${deploy.target}: ${deploy.deployId} ${deploy.status}`)
        }
    }
    if (!options.deploy) {
        if (redeploy.length > 0) {
            printDiagnostic(
                `Running functions keep the old value until the next successful deploy (no code change needed): ${redeploy.map((entry) => entry.command).join(" ; ")} (or rerun with --deploy).`,
            )
        } else if (payload.changes.some((change) => change.change !== "UNCHANGED")) {
            printDiagnostic("Nothing to redeploy: the environments that changed have not been deployed yet; the value applies on their first deploy.")
        }
    }
    const failed = deploys.find((deploy) => deploy.status === "FAILED")
    if (failed) {
        throw new CliError(`The ${failed.target} redeploy failed (${failed.deployId}); the value is stored and applies on the next successful deploy.`, EXIT_FAILURE)
    }
}

function describeChange(change: GqlProjectSecretValueChange): string {
    const where = `${change.environmentName} (${change.target.toLowerCase()}, ${change.environmentId})`
    const fingerprints =
        change.change === "UPDATED"
            ? ` ${change.previousFingerprint ?? "?"} -> ${change.fingerprint ?? "?"}`
            : change.change === "REMOVED"
              ? ` was ${change.previousFingerprint ?? "?"}`
              : change.fingerprint
                ? ` ${change.fingerprint}`
                : ""
    const label = change.keptOwnValue
        ? "kept its own value (set by environment id)"
        : { CREATED: "set", UPDATED: "changed", UNCHANGED: "unchanged (same value)", REMOVED: "unset" }[change.change]
    return `${where}: ${label}${change.keptOwnValue ? "" : fingerprints}${change.redeployNeeded ? "; redeploy needed" : ""}`
}

/** Refuses locally what the server would refuse, before the value travels. */
function assertCarriable(value: string): void {
    if (value.length === 0) {
        throw new CliError("The value was empty.", EXIT_USAGE)
    }
    if (value.length > SECRET_VALUE_MAX_LENGTH) {
        throw new CliError(
            `Secret values are capped at ${SECRET_VALUE_MAX_LENGTH} characters (this one has ${value.length}).`,
            EXIT_USAGE,
        )
    }
    if (value.includes("\u0000")) {
        throw new CliError(
            "The value contains a NUL character, which no environment variable can carry. Encode it first (base64) and decode it in the app.",
            EXIT_USAGE,
        )
    }
}

/**
 * The value from stdin: piped (the documented path for agents, and for
 * multi-line values), or typed or pasted at a hidden prompt on a terminal.
 * Never echoed. Returned as read: the server trims edge whitespace unless
 * --no-trim.
 */
export async function readSecretValue(name: string): Promise<string> {
    if (process.stdin.isTTY) {
        const typed = await promptHidden(
            `Value for ${name} (input hidden; Enter finishes. A pasted multi-line value is kept whole and finishes with Ctrl-D; or pipe it on stdin): `,
        )
        if (typed.length === 0) {
            throw new CliError("The value was empty.", EXIT_USAGE)
        }
        return typed
    }
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer))
    }
    const value = Buffer.concat(chunks).toString("utf8")
    if (value.length === 0) {
        throw new CliError(
            "The value on stdin was empty. Pipe it in: printf %s \"$VALUE\" | spaceboy secrets set NAME --project <id>",
            EXIT_USAGE,
        )
    }
    return value
}

/** The hidden prompt's state between chunks of terminal input. */
export interface HiddenInputState {
    value: string
    /** Inside a bracketed paste (ESC[200~ ... ESC[201~). */
    inPaste: boolean
    /** A line break arrived as part of a paste: Enter adds a line, Ctrl-D finishes. */
    multiline: boolean
    done: boolean
    cancelled: boolean
}

export const initialHiddenInput: HiddenInputState = { value: "", inPaste: false, multiline: false, done: false, cancelled: false }

const PASTE_START = "\u001b[200~"
const PASTE_END = "\u001b[201~"

/**
 * One chunk of raw terminal input into the hidden prompt. A line break
 * finishes the value only when typed (Enter) on a single-line value. A line
 * break inside a paste (bracketed, or followed by more input in the same
 * chunk, for terminals without bracketed paste) is kept, and the value then
 * finishes with Ctrl-D, so a pasted PEM key is never cut at its first line.
 */
export function hiddenInputStep(state: HiddenInputState, chunk: string): HiddenInputState {
    const next = { ...state }
    let index = 0
    while (index < chunk.length && !next.done && !next.cancelled) {
        if (chunk.startsWith(PASTE_START, index)) {
            next.inPaste = true
            index += PASTE_START.length
            continue
        }
        if (chunk.startsWith(PASTE_END, index)) {
            next.inPaste = false
            index += PASTE_END.length
            continue
        }
        const character = chunk[index]!
        index += 1
        if (character === "\u0003") {
            next.cancelled = true
        } else if (character === "\u0004") {
            next.done = true
        } else if (character === "\u007f" || character === "\b") {
            next.value = next.value.slice(0, -1)
        } else if (character === "\r" || character === "\n") {
            if (character === "\r" && chunk[index] === "\n") {
                index += 1
            }
            const morePasted = index < chunk.length && !chunk.startsWith(PASTE_END, index)
            if (next.inPaste || next.multiline || morePasted) {
                next.value += "\n"
                next.multiline = true
            } else {
                next.done = true
            }
        } else {
            next.value += character
        }
    }
    return next
}

async function promptHidden(question: string): Promise<string> {
    process.stderr.write(question)
    const stdin = process.stdin
    stdin.setRawMode?.(true)
    // Ask the terminal to mark pastes, so line breaks in them are kept.
    process.stderr.write("\u001b[?2004h")
    stdin.resume()
    stdin.setEncoding("utf8")
    try {
        return await new Promise<string>((resolve, reject) => {
            let state = initialHiddenInput
            const onData = (chunk: string): void => {
                const wasMultiline = state.multiline
                state = hiddenInputStep(state, chunk)
                if (state.multiline && !wasMultiline && !state.done) {
                    process.stderr.write("\n(multi-line value: press Ctrl-D to finish) ")
                }
                if (state.cancelled) {
                    stdin.off("data", onData)
                    process.stderr.write("\n")
                    reject(new CliError("Cancelled.", EXIT_USAGE))
                } else if (state.done) {
                    stdin.off("data", onData)
                    process.stderr.write("\n")
                    resolve(state.value)
                }
            }
            stdin.on("data", onData)
        })
    } finally {
        process.stderr.write("\u001b[?2004l")
        stdin.setRawMode?.(false)
        stdin.pause()
    }
}
