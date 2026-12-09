import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { dashboardUrl } from "../config.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    DeleteConnectionData,
    GqlCredentialBinding,
    GqlCredentialConnection,
    SetBindingData,
    deleteConnectionMutation,
    setBindingMutation,
} from "../mobileOperations.js"
import { formatInstant, printDiagnostic, printJson, printSuccess, printTable } from "../output.js"
import { projectOptionDescription, readProjectLink } from "../projectLink.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

/**
 * `spaceboy integrations stripe connect|status|disconnect`: the Stripe
 * secret key a payments app (PAYMENTS capability) needs to go live. The
 * same organization connection the project's Connections page creates
 * (createStripeIntegrationConnection, which checks the key with Stripe
 * before storing it), routed to a project by an integration binding.
 *
 * The key is read from stdin when piped, or from a hidden terminal prompt.
 * There is no option that takes it (arguments land in shell history and
 * process listings), it is never echoed or printed, and an error message
 * that somehow repeats it is redacted before it reaches the terminal. The
 * API returns only the label and "Key ending in 1234".
 */

const provider = "STRIPE"
const keyPattern = /^(sk|rk)_(live|test)_[A-Za-z0-9]{8,}$/
const stripeApiKeysUrl = "https://dashboard.stripe.com/apikeys"
const maxKeyBytes = 4 * 1024

interface StripeConnection extends GqlCredentialConnection {
    stripeLivemode: boolean | null
}

const connectionFields = "id provider label status detail failureReason verifiedAt createdTime stripeLivemode"

const stripeConnectionsQuery = `
  query CliStripeConnections($input: IntegrationConnectionsInput!, $bindingsInput: IntegrationBindingsInput!) {
    integrationConnections(input: $input) { ${connectionFields} }
    integrationBindings(input: $bindingsInput) { id provider projectId posture connectionId }
  }
`

interface StripeConnectionsData {
    integrationConnections: StripeConnection[]
    integrationBindings: GqlCredentialBinding[]
}

const createStripeConnectionMutation = `
  mutation CliCreateStripeConnection($input: CreateStripeIntegrationConnectionInput!) {
    createStripeIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
interface CreateStripeConnectionData {
    createStripeIntegrationConnection: StripeConnection
}

// Selected only on the development path, which needs a server that knows
// the field anyway; the shared queries stay readable by older servers.
const createDevelopmentStripeConnectionMutation = `
  mutation CliCreateDevelopmentStripeConnection($input: CreateStripeIntegrationConnectionInput!) {
    createStripeIntegrationConnection(input: $input) { ${connectionFields} stripeDevelopmentOnly }
  }
`

const projectCapabilitiesQuery = `
  query CliProjectCapabilities($input: ProjectDeployShapeInput!) {
    projectDeployShape(input: $input) { capabilities }
  }
`
interface ProjectCapabilitiesData {
    projectDeployShape: { capabilities: string[] }
}

export function connectCommand(projectId: string | undefined): string {
    return `spaceboy integrations stripe connect${projectId === undefined ? "" : ` --project ${projectId}`}`
}

/** The development path: a test-mode key for real Stripe test checkout on development deploys. */
export function developmentConnectCommand(projectId: string | undefined): string {
    return `spaceboy integrations stripe connect --development${projectId === undefined ? "" : ` --project ${projectId}`}`
}

function connectionsPageUrl(projectId: string | undefined): string {
    const base = `${dashboardUrl()}/project/settings/integrations`
    return projectId === undefined ? base : `${base}?project=${encodeURIComponent(projectId)}&connect=STRIPE`
}

export function registerStripeCommands(integrations: Command, program: Command): void {
    const isJson = (): boolean => program.opts<{ json?: boolean }>().json === true
    const stripe = integrations
        .command("stripe")
        .description(
            "The Stripe secret key payments apps need to go live (development deploys simulate checkout, or run Stripe test mode with connect --development): connect, status, disconnect",
        )

    stripe
        .command("connect")
        .description(
            `Connect a Stripe secret key (Stripe Dashboard -> Developers -> API keys; sk_live_, sk_test_ or a restricted rk_ key). Pipe it on stdin or type it at the hidden prompt; it is never taken as an argument. Stripe checks it before it is stored`,
        )
        .option("--project <projectId>", `${projectOptionDescription}; without either, the key becomes the organization default`)
        .option("--label <label>", "Display label (default: the Stripe account name)")
        .option("--replace", "Confirm replacing the key production uses now (asked at a terminal; required otherwise)")
        .option(
            "--allow-test-key-in-production",
            "Accept a test-mode key (sk_test_/rk_test_) although production checkout would then take no real payments",
        )
        .option(
            "--development",
            "Connect a test-mode key (sk_test_/rk_test_) for development deploys only: real Stripe test checkout there, never used by production (live keys are refused)",
        )
        .action(async (options: { project?: string; label?: string; replace?: boolean; allowTestKeyInProduction?: boolean; development?: boolean }) => {
            const projectId = options.project ?? readProjectLink()
            const interactive = process.stdin.isTTY === true
            if (options.development === true && (options.allowTestKeyInProduction === true || options.replace === true)) {
                throw new CliError(
                    "--development connects a key for development only; it never touches production, so --allow-test-key-in-production and --replace do not apply. Nothing was sent.",
                    EXIT_USAGE,
                )
            }
            const secretKey = await readSecretKey()
            if (!keyPattern.test(secretKey)) {
                throw new CliError(
                    `That is not a Stripe secret key (expected sk_live_..., sk_test_... or a restricted rk_ key from ${stripeApiKeysUrl}). Nothing was sent.`,
                    EXIT_USAGE,
                )
            }
            // A connected key is what production deploys use; a test-mode
            // key there means customers see a checkout that takes no money.
            const testMode = /^(?:sk|rk)_test_/.test(secretKey)
            if (options.development === true) {
                await connectForDevelopment(secretKey, testMode, projectId, options.label, isJson())
                return
            }
            if (testMode && options.allowTestKeyInProduction !== true) {
                throw new CliError(
                    "That is a test-mode key. Connected here it is what production uses: customers would see Stripe's test checkout, " +
                        "no real payment would be taken, and orders would look paid without money arriving. Nothing was sent. " +
                        `For real Stripe test checkout on development deploys, connect it there instead: ${developmentConnectCommand(projectId)}. ` +
                        "For production, connect a live key (sk_live_ or rk_live_), or pass --allow-test-key-in-production if that is really what you want.",
                    EXIT_USAGE,
                )
            }
            const account = await resolveAccount()
            const before = await listStripe(account.id)
            // Replacing the key production uses now needs a yes.
            const replaced = productionKey(projectId, before.connections, before.bindings)
            if (replaced !== undefined && options.replace !== true) {
                const what = `production${projectId !== undefined ? ` for ${projectId}` : ""} uses ${replaced.id} ("${replaced.label}"${replaced.detail ? `, ${replaced.detail.toLowerCase()}` : ""})`
                const yes = interactive && (await confirm(`Stripe: ${what}. Replace it with the new key? [y/N] `))
                if (!yes) {
                    throw new CliError(
                        `Not replaced: ${what}. Nothing was sent. To replace it, run again with --replace.`,
                        EXIT_USAGE,
                    )
                }
            }
            let connection: StripeConnection
            try {
                connection = (
                    await graphqlRequest<CreateStripeConnectionData>(createStripeConnectionMutation, {
                        input: {
                            accountId: account.id,
                            secretKey,
                            label: options.label ?? null,
                            idempotencyKey: newIdempotencyKey(),
                        },
                    })
                ).createStripeIntegrationConnection
            } catch (error) {
                throw redacted(error, secretKey)
            }
            const after = await listStripe(account.id)
            const route = await routeTo(account.id, connection.id, projectId, after.bindings)
            const previous = before.connections.filter((existing) => existing.id !== connection.id)
            const result = {
                provider,
                connection,
                livemode: connection.stripeLivemode,
                routedTo: route,
                previousConnectionIds: previous.map((existing) => existing.id),
                replaced: replaced === undefined ? null : { id: replaced.id, label: replaced.label, detail: replaced.detail },
            }
            if (replaced !== undefined) {
                printDiagnostic(
                    `Replaced ${replaced.id} for production. Live deployments keep the old key until the next deploy` +
                        (projectId !== undefined ? `: spaceboy deploy --project ${projectId} --target production` : " of each project") + ".",
                )
            }
            if (testMode) {
                printDiagnostic("Warning: a test-mode key is connected for production; production checkout will take no real payments until you connect a live key.")
            }
            if (isJson()) {
                printJson(result)
                return
            }
            printSuccess(
                `Connected Stripe "${connection.label}" (${connection.id}${connection.detail ? `, ${connection.detail.toLowerCase()}` : ""}); ` +
                    (route.projectId === null
                        ? "it is the organization default."
                        : `project ${route.projectId} uses it.`),
            )
            if (connection.stripeLivemode === false && !testMode) {
                printDiagnostic("This is a test-mode key: production checkout will not take real payments until you connect a live key.")
            }
            if (previous.length > 0) {
                printDiagnostic(
                    `Other Stripe connection(s) kept: ${previous.map((existing) => existing.id).join(", ")}. Remove with: spaceboy integrations stripe disconnect --connection <id> --yes`,
                )
            }
        })

    stripe
        .command("status")
        .description("Whether a Stripe key is connected, and which one the project's production deploys use (never the key itself)")
        .option("--project <projectId>", `${projectOptionDescription}; optional`)
        .action(async (options: { project?: string }) => {
            const projectId = options.project ?? readProjectLink()
            const account = await resolveAccount()
            const { connections, bindings } = await listStripe(account.id)
            const production = projectId === undefined ? undefined : resolveFor(projectId, "PROD", connections, bindings)
            const development = projectId === undefined ? undefined : resolveFor(projectId, "DEV", connections, bindings)
            const result = {
                provider,
                connected: connections.some((connection) => connection.status === "CONNECTED"),
                connections: connections.map((connection) => describe(connection, bindings)),
                project:
                    projectId === undefined
                        ? null
                        : {
                              projectId,
                              productionConnectionId: production?.id ?? null,
                              productionLivemode: production?.stripeLivemode ?? null,
                              developmentConnectionId: development?.id ?? null,
                              developmentLivemode: development?.stripeLivemode ?? null,
                          },
                ...(production === undefined ? { next: connectCommand(projectId) } : {}),
            }
            if (isJson()) {
                printJson(result)
                return
            }
            if (connections.length > 0) {
                printTable(
                    ["ID", "LABEL", "STATUS", "MODE", "IN USE", "DETAIL", "VERIFIED"],
                    result.connections.map((row) => [
                        row.id,
                        row.label,
                        row.status,
                        row.stripeLivemode === null ? "-" : row.stripeLivemode ? "live" : "test",
                        row.orgDefault ? "org default" : row.boundProjectIds.length > 0 ? `projects: ${row.boundProjectIds.join(",")}` : "-",
                        row.failureReason ?? row.detail ?? "-",
                        formatInstant(row.verifiedAt),
                    ]),
                )
            }
            if (projectId === undefined) {
                if (connections.length === 0) {
                    printDiagnostic(`No Stripe key connected. Connect one: ${connectCommand(undefined)}`)
                }
                return
            }
            if (production === undefined) {
                printDiagnostic(
                    `Project ${projectId} has no Stripe key for production; going live with payments is refused until it does. ` +
                        `Connect one: ${connectCommand(projectId)} (or ${connectionsPageUrl(projectId)}).`,
                )
            } else {
                printDiagnostic(
                    `Project ${projectId} goes live with Stripe "${production.label}" (${production.stripeLivemode === false ? "test mode: no real payments" : "live mode"}).`,
                )
            }
            printDiagnostic(
                development === undefined
                    ? `Development deploys of ${projectId} run the simulated checkout. For real Stripe test checkout there: ${developmentConnectCommand(projectId)}.`
                    : `Development deploys of ${projectId} use Stripe "${development.label}" (${development.stripeLivemode === false ? "test mode" : "live mode"}).`,
            )
        })

    stripe
        .command("disconnect")
        .description("Remove a stored Stripe key. Production deploys of payments apps that used it are refused until another is connected")
        .option("--connection <connectionId>", "Which connection (required when more than one is connected)")
        .option("--yes", "Confirm the removal (required)")
        .action(async (options: { connection?: string; yes?: boolean }) => {
            const account = await resolveAccount()
            const { connections } = await listStripe(account.id)
            let target: StripeConnection | undefined
            if (options.connection !== undefined) {
                target = connections.find((connection) => connection.id === options.connection)
                if (target === undefined) {
                    throw new CliError(`No Stripe connection ${options.connection} in this organization.`, EXIT_FAILURE)
                }
            } else if (connections.length === 1) {
                target = connections[0]
            } else if (connections.length === 0) {
                throw new CliError("No Stripe key is connected; nothing to disconnect.", EXIT_FAILURE)
            } else {
                throw new CliError(
                    `${String(connections.length)} Stripe connections exist (${connections
                        .map((connection) => connection.id)
                        .join(", ")}); choose one with --connection <id>.`,
                    EXIT_USAGE,
                )
            }
            if (options.yes !== true) {
                throw new CliError(
                    `Disconnecting removes the stored Stripe key "${target!.label}" (${target!.id}). Re-run with --yes to confirm.`,
                    EXIT_USAGE,
                    undefined,
                    { kind: "run_command", value: `spaceboy integrations stripe disconnect --connection ${target!.id} --yes` },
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
            printSuccess(`Disconnected Stripe "${deleted.label}" (${deleted.id}).`)
        })
}

/**
 * `connect --development`: a test-mode key the server stores as
 * development-only and routes to DEV posture (the project's, or the
 * organization's without a project). It never becomes the organization
 * default and the server refuses routing it to production, so nothing here
 * asks about replacing production's key.
 */
async function connectForDevelopment(
    secretKey: string,
    testMode: boolean,
    projectId: string | undefined,
    label: string | undefined,
    json: boolean,
): Promise<void> {
    if (!testMode) {
        throw new CliError(
            "That is a live-mode key. The development connection takes test-mode keys only (sk_test_ or rk_test_ from " +
                `${stripeApiKeysUrl} with "Test mode" on), so development checkout can never take real money. Nothing was sent. ` +
                `Live keys are for production: ${connectCommand(projectId)}.`,
            EXIT_USAGE,
        )
    }
    const account = await resolveAccount()
    let connection: StripeConnection & { stripeDevelopmentOnly?: boolean | null }
    try {
        connection = (
            await graphqlRequest<CreateStripeConnectionData>(createDevelopmentStripeConnectionMutation, {
                input: {
                    accountId: account.id,
                    secretKey,
                    label: label ?? null,
                    idempotencyKey: newIdempotencyKey(),
                    developmentOnly: true,
                    projectId: projectId ?? null,
                },
            })
        ).createStripeIntegrationConnection
    } catch (error) {
        throw redacted(error, secretKey)
    }
    const redeploy = `spaceboy deploy${projectId === undefined ? "" : ` --project ${projectId}`} --target development`
    // The key is routed to this project's DEV posture, which outranks every
    // other binding. Organization-wide it only covers projects without a
    // binding of their own: a project bound to its own key (what a normal
    // `connect --project` creates) keeps using that key on development.
    let overriddenProjects: string[] = []
    if (projectId === undefined) {
        const { connections, bindings } = await listStripe(account.id)
        overriddenProjects = [
            ...new Set(
                bindings.flatMap((entry) =>
                    entry.projectId !== null &&
                    entry.posture !== "PROD" &&
                    connections.some((other) => other.id === entry.connectionId && other.status === "CONNECTED") &&
                    entry.connectionId !== connection.id
                        ? [entry.projectId]
                        : [],
                ),
            ),
        ]
    }
    if (json) {
        printJson({
            provider,
            connection,
            livemode: connection.stripeLivemode,
            developmentOnly: true,
            routedTo: { projectId: projectId ?? null, posture: "DEV" },
            ...(overriddenProjects.length === 0 ? {} : { projectsWithOwnKey: overriddenProjects }),
            next: redeploy,
        })
        return
    }
    printSuccess(
        `Connected Stripe test key "${connection.label}" (${connection.id}${connection.detail ? `, ${connection.detail.toLowerCase()}` : ""}) ` +
            (projectId === undefined
                ? "for development only, for projects in this organization without a Stripe key of their own. "
                : `for development only, for project ${projectId} only. `) +
            "Production never uses it.",
    )
    if (overriddenProjects.length > 0) {
        printDiagnostic(
            `Note: development deploys of ${overriddenProjects.join(", ")} keep using the project's own Stripe key. To use this test key there: ${developmentConnectCommand("<projectId>")}.`,
        )
    }
    printDiagnostic(
        `Redeploy development to switch checkout from simulated to Stripe test mode (pay with test card 4242 4242 4242 4242): ${redeploy}`,
    )
}

async function listStripe(
    accountId: string,
): Promise<{ connections: StripeConnection[]; bindings: GqlCredentialBinding[] }> {
    const data = await graphqlRequest<StripeConnectionsData>(
        stripeConnectionsQuery,
        { input: { accountId }, bindingsInput: { accountId } },
    )
    return {
        connections: data.integrationConnections.filter((connection) => connection.provider === provider),
        bindings: data.integrationBindings.filter((binding) => binding.provider === provider),
    }
}

/**
 * The server's resolution order (IntegrationService.resolveConnection):
 * project+posture, project, posture, organization default; a binding to a
 * connection that is not CONNECTED falls through.
 */
function resolveFor(
    projectId: string,
    posture: "DEV" | "PROD",
    connections: StripeConnection[],
    bindings: GqlCredentialBinding[],
): StripeConnection | undefined {
    const scopes: [string | null, "DEV" | "PROD" | null][] = [
        [projectId, posture],
        [projectId, null],
        [null, posture],
        [null, null],
    ]
    for (const [scopeProject, scopePosture] of scopes) {
        const binding = bindings.find((entry) => entry.projectId === scopeProject && entry.posture === scopePosture)
        const connection = connections.find((entry) => entry.id === binding?.connectionId)
        if (connection?.status === "CONNECTED") {
            return connection
        }
    }
    return undefined
}

/** The connected key production uses now: the project's, or the organization's without a project. */
function productionKey(
    projectId: string | undefined,
    connections: StripeConnection[],
    bindings: GqlCredentialBinding[],
): StripeConnection | undefined {
    if (projectId !== undefined) {
        return resolveFor(projectId, "PROD", connections, bindings)
    }
    for (const posture of ["PROD", null] as const) {
        const binding = bindings.find((entry) => entry.projectId === null && entry.posture === posture)
        const connection = connections.find((entry) => entry.id === binding?.connectionId)
        if (connection?.status === "CONNECTED") {
            return connection
        }
    }
    return undefined
}

/** A yes/no question on the terminal (stderr), default no. */
async function confirm(question: string): Promise<boolean> {
    const { createInterface } = await import("node:readline/promises")
    const prompt = createInterface({ input: process.stdin, output: process.stderr })
    try {
        return /^y(?:es)?$/i.test((await prompt.question(question)).trim())
    } finally {
        prompt.close()
    }
}

/**
 * Makes the new key the one used: for the project (its production deploys
 * resolve to it), or as the organization default without a project. The
 * server binds only an organization's first connection by itself, so a
 * replacement key would otherwise be stored but never used.
 */
async function routeTo(
    accountId: string,
    connectionId: string,
    projectId: string | undefined,
    bindings: GqlCredentialBinding[],
): Promise<{ projectId: string | null; posture: "DEV" | "PROD" | null }> {
    let scope: { projectId: string | null; posture: "DEV" | "PROD" | null } = { projectId: null, posture: null }
    if (projectId !== undefined) {
        // Re-point the project's own binding that production would use, if
        // there is one; otherwise add a project binding over the org default.
        const own =
            bindings.find((binding) => binding.projectId === projectId && binding.posture === "PROD")
            ?? bindings.find((binding) => binding.projectId === projectId && binding.posture === null)
        const orgDefault = bindings.find((binding) => binding.projectId === null && binding.posture === null)
        const orgProd = bindings.find((binding) => binding.projectId === null && binding.posture === "PROD")
        const effective = own ?? orgProd ?? orgDefault
        if (own === undefined && effective?.connectionId === connectionId) {
            return { projectId: null, posture: effective.posture }
        }
        scope = { projectId, posture: own?.posture ?? null }
    }
    const existing = bindings.find((binding) => binding.projectId === scope.projectId && binding.posture === scope.posture)
    if (existing?.connectionId !== connectionId) {
        await graphqlRequest<SetBindingData>(setBindingMutation, {
            input: {
                accountId,
                provider,
                projectId: scope.projectId,
                posture: scope.posture,
                connectionId,
                idempotencyKey: newIdempotencyKey(),
            },
        })
    }
    return scope
}

function describe(connection: StripeConnection, bindings: GqlCredentialBinding[]) {
    const own = bindings.filter((binding) => binding.connectionId === connection.id)
    return {
        ...connection,
        orgDefault: own.some((binding) => binding.projectId === null && binding.posture === null),
        boundProjectIds: own.flatMap((binding) => (binding.projectId === null ? [] : [binding.projectId])),
    }
}

/** Strips the key from an error before it can be printed. */
export function redacted(error: unknown, secretKey: string): unknown {
    if (!(error instanceof CliError)) {
        return error instanceof Error && error.message.includes(secretKey)
            ? new CliError(error.message.split(secretKey).join("[redacted]"), EXIT_FAILURE)
            : error
    }
    const message = error.message.split(secretKey).join("[redacted]")
    const details =
        error.details === undefined
            ? undefined
            : (JSON.parse(JSON.stringify(error.details).split(secretKey).join("[redacted]")) as unknown)
    return new CliError(message, error.exitCode, error.apiCode, error.action, details)
}

/**
 * The key from stdin when piped (`printf %s "$KEY" | spaceboy ...`), or a
 * hidden prompt on a terminal: nothing typed or pasted is echoed.
 */
async function readSecretKey(): Promise<string> {
    if (process.stdin.isTTY) {
        return (await promptHidden("Stripe secret key (input hidden): ")).trim()
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of process.stdin) {
        const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
        size += buffer.length
        if (size > maxKeyBytes) {
            throw new CliError("stdin is larger than any Stripe key; nothing was sent.", EXIT_USAGE)
        }
        chunks.push(buffer)
    }
    const key = Buffer.concat(chunks).toString("utf8").trim()
    if (key.length === 0) {
        throw new CliError(
            "No key on stdin. Pipe it in (printf %s \"$STRIPE_SECRET_KEY\" | spaceboy integrations stripe connect) or run the command in a terminal to type it at a hidden prompt.",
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
                    finish(new CliError("That is longer than any Stripe key; nothing was sent.", EXIT_USAGE))
                    return
                }
            }
        }
        stdin.on("data", onData)
    })
}

/**
 * For commands on the way to production (`billing publish`): when the
 * project takes payments and no Stripe key would reach its production
 * deploys, the note to print. Best-effort: any failure (older server, no
 * access) yields undefined and the caller says nothing.
 */
export async function paymentsWithoutStripeNote(
    projectId: string,
): Promise<{ message: string; next: string } | undefined> {
    try {
        const shape = await graphqlRequest<ProjectCapabilitiesData>(projectCapabilitiesQuery, { input: { projectId } })
        if (!shape.projectDeployShape.capabilities.includes("PAYMENTS")) {
            return undefined
        }
        const account = await resolveAccount()
        const { connections, bindings } = await listStripe(account.id)
        if (resolveFor(projectId, "PROD", connections, bindings) !== undefined) {
            return undefined
        }
        const next = connectCommand(projectId)
        return {
            message:
                "This app takes payments, and no Stripe key is connected for it: production deploys are refused until one is. " +
                `Connect it with: ${next} (or on ${connectionsPageUrl(projectId)}).`,
            next,
        }
    } catch {
        return undefined
    }
}
