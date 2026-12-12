import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Command } from "commander"
import { environmentAlias } from "./environments.js"
import { graphqlRequest } from "../client.js"
import { configPath } from "../config.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    checkStepResponse,
    DEFAULT_PERSONA,
    classifyGraphqlDocument,
    loadVerifyFile,
    StepResponse,
    VerifyFile,
    VerifyStep,
} from "../appVerify.js"
import { resolveDeployedEnvironmentId } from "../deployedEnvironment.js"
import { fetchTestInbox, isReservedTestAddress } from "./mail.js"
import {
    EnvironmentInfrastructureData,
    environmentInfrastructureQuery,
    GqlDevAppSession,
    MailMessagesData,
    mailMessagesQuery,
    MintDevAppSessionData,
    mintDevAppSessionMutation,
    SetTestSessionsEnabledData,
    setTestSessionsEnabledMutation,
} from "../operations.js"
import { printDiagnostic, printFailure, printJson, printLine, printSuccess } from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { resolveAccount } from "../resolve.js"

/** How long `app request` keeps trying an endpoint that is not answering as an API yet. */
export const appRequestRetry = { intervalMs: 5_000, totalMs: 60_000 }

const NO_APPLICATION_USER = /no authenticated application user/i

/**
 * Talk to a project's deployed app the way a signed-in user would, from the
 * terminal, without an inbox:
 *
 * - `app signin --persona <name>` / `app request --persona <name>`: a
 *   platform-minted TEST session (15 minutes, development only) for a test
 *   persona declared in the project's spaceboy.verify.json. Its address is
 *   `<persona>@<deploy-slug>.dev.spaceboy.test`, never a real person's; the
 *   starter maps it to an app user and the app's persona seed makes it a
 *   member of what its roles say.
 * - `app verify`: runs the smoke steps in spaceboy.verify.json (each as its
 *   persona) and exits non-zero when one fails. On production it runs only
 *   the steps that need no sign-in and change nothing.
 * - `app signin --email you@yourdomain --send-code` then `--code`: a real
 *   sign-in through the app's own emailed code, for a mailbox you read; or
 *   `app signin --email rider@example.com --send-code` (development): the
 *   platform keeps a test address's code in its test inbox and this reads
 *   it and signs in, in one step.
 *
 * Never read sign-in codes from the app's database or sign in as a real
 * person's address: the platform refuses to mint for one.
 */
export function registerAppCommands(program: Command): void {
    const app = program
        .command("app")
        .description(
            "Sign in to and verify a project's deployed app as a declared test persona (development only), and run its smoke steps (`app verify`)",
        )

    app.command("signin")
        .description(
            "Get a 15-minute TEST session on the deployed development app for a test persona declared in spaceboy.verify.json (no email is sent); or, with --email and --send-code then --code, sign in through the app's own emailed code as a mailbox you read",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--env <mode>", "Target environment mode (dev only)", "dev")
        .option("--environment <environment>", "Target a specific environment: an id, or development (must be dev)")
        .option("--persona <name>", `Test persona from spaceboy.verify.json (default: ${DEFAULT_PERSONA}, no roles)`)
        .option("--file <path>", "Personas and smoke steps file (default: ./spaceboy.verify.json)")
        .option("--email <email>", "With --send-code/--code: a mailbox you can read, or a test address (name@example.com) whose code the platform keeps")
        .option("--send-code", "Ask the app to send its sign-in code to --email; for a test address, read it and finish the sign-in")
        .option("--code <code>", "The emailed code: completes the sign-in and keeps the session for `app request`")
        .addHelpText(
            "after",
            `
Test personas are declared in spaceboy.verify.json:
  { "personas": { "manager": { "displayName": "Test Manager", "roles": ["manager"] } } }
The app gives the roles meaning in its persona seed
(firebase/functions/src/Services/Identity/TestPersonaSeed.ts); the role "operator"
makes the persona an app operator. Test sessions exist only on development.

Test users through the app's own sign-in (development only): a reserved test
address (name@example.com, name@anything.test) is never mailed; the platform
keeps its code in the development test inbox, and --send-code reads it and
signs in, in one step:
  spaceboy app signin --email rider@example.com --send-code
Any number of test users this way; \`spaceboy mail test-inbox\` lists the codes
(for signing in through the web page). Production refuses test addresses.

Never read sign-in codes or tokens from the app's database, and never sign in
as a real person's address: test personas and test addresses are the
sanctioned way in.`,
        )
        .action(
            async (rawOptions: {
                project?: string
                env: string
                environment?: string
                persona?: string
                file?: string
                email?: string
                sendCode?: boolean
                code?: string
            }) => {
                const options = { ...rawOptions, project: requireProjectId(rawOptions.project) }
                const json = program.opts<{ json?: boolean }>().json === true
                assertDevMode(options.env)
                if (options.sendCode === true || options.code !== undefined) {
                    await signInThroughApp(options, json)
                    return
                }
                const session = await mintDevAppSession({
                    ...options,
                    persona: personaInput(options.persona, loadVerifyFile(options.file)),
                })
                if (json) {
                    printJson(session)
                    return
                }
                printLine(`token:       ${session.accessToken}`)
                printLine(`type:        ${session.tokenType}`)
                printLine(`expires in:  ${session.expiresInSeconds}s`)
                printLine(`persona:     ${session.persona ?? DEFAULT_PERSONA} (TEST session)`)
                printLine(`user:        ${session.email}`)
                printLine(`roles:       ${(session.personaRoles ?? []).join(", ") || "(none)"}`)
                printLine(`endpoint:    ${session.graphqlUrl}`)
                printLine(`environment: ${session.environmentId}`)
            },
        )

    app.command("signout")
        .description("Forget the app sign-in kept for this project's dev app")
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .action((rawOptions: { project?: string }) => {
            const projectId = requireProjectId(rawOptions.project)
            const json = program.opts<{ json?: boolean }>().json === true
            const removed = forgetAppSession(projectId)
            if (json) {
                printJson({ projectId, signedOut: removed })
                return
            }
            printSuccess(removed ? `Forgot the app sign-in for ${projectId}.` : `No app sign-in was kept for ${projectId}.`)
        })

    app.command("request")
        .description(
            "Run a GraphQL document against the deployed development app: as --persona (a TEST session), else as the user kept by `app signin --code`, else as the default test persona",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .requiredOption("--query <graphql>", "GraphQL document, or @file to read from a file")
        .option("--env <mode>", "Target environment mode (dev only)", "dev")
        .option("--environment <environment>", "Target a specific environment: an id, or development (must be dev)")
        .option("--persona <name>", "Test persona from spaceboy.verify.json")
        .option("--file <path>", "Personas and smoke steps file (default: ./spaceboy.verify.json)")
        .option("--email <email>", "Use the app sign-in kept for this address (`app signin --code`)")
        .option("--test-identity", "Use a test session even when an app sign-in is kept")
        .option("--variables <json>", "GraphQL variables as JSON, or @file to read from a file")
        .action(
            async (rawOptions: {
                project?: string
                query: string
                env: string
                environment?: string
                persona?: string
                file?: string
                email?: string
                testIdentity?: boolean
                variables?: string
            }) => {
                const options = { ...rawOptions, project: requireProjectId(rawOptions.project) }
                const json = program.opts<{ json?: boolean }>().json === true
                assertDevMode(options.env)
                const query = readArgOrFile(options.query, "query")
                const variables = parseVariables(options.variables)
                const useTestSession = options.testIdentity === true || options.persona !== undefined
                const kept = useTestSession ? undefined : await keptAppSession(options)
                const session =
                    kept ??
                    (await mintDevAppSession({
                        project: options.project,
                        environment: options.environment,
                        persona: personaInput(options.persona, loadVerifyFile(options.file)),
                    }))
                const result = await sendAppGraphql(session, query, variables, {
                    hint:
                        kept !== undefined
                            ? `spaceboy app signin --project ${options.project} --email ${kept.email} --send-code`
                            : `spaceboy app request --project ${options.project}${options.persona ? ` --persona ${options.persona}` : ""} (each run mints a new test session)`,
                })
                // The response is the deliverable, so it always goes to
                // stdout as JSON — the same shape whether or not --json is
                // set (there is nothing else meaningful to render).
                printJson(result)
                if (Array.isArray(result.errors) && result.errors.length > 0) {
                    if (!json) {
                        printDiagnostic("The app returned GraphQL errors (see the \"errors\" array above).")
                    }
                    if (kept === undefined && NO_APPLICATION_USER.test(JSON.stringify(result.errors))) {
                        // An app on a starter older than test personas
                        // accepts the token but gives it no app user.
                        printDiagnostic(
                            "The API accepted the test session but gave it no app user: the app's starter predates test personas. "
                                + "Upgrade the starter (spaceboy kernel upgrade) to get persona users.",
                        )
                    }
                }
            },
        )

    app.command("verify")
        .description(
            "Run the smoke steps in spaceboy.verify.json against the deployed app and report pass/fail per step (exit 0 all passed, 1 a step failed, 2 the file is invalid)",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--env <mode>", "dev (every step) or prod (only steps with no sign-in that change nothing)", "dev")
        .option("--environment <environment>", "Target a specific environment: an id, or development / production")
        .option("--file <path>", "Personas and smoke steps file (default: ./spaceboy.verify.json)")
        .option("--step <name>", "Run only the steps whose name contains this text")
        .addHelpText(
            "after",
            `
Run it after every \`spaceboy push\`. spaceboy.verify.json:
  {
    "personas": { "member": { "displayName": "Test Member", "roles": ["member"] } },
    "steps": [
      { "name": "home page", "http": { "base": "site", "path": "/" }, "expect": { "status": 200 } },
      { "name": "anonymous is refused", "graphql": { "query": "{ currentUser { id } }" },
        "expect": { "errorCode": "UNAUTHENTICATED" } },
      { "name": "member sees projects", "as": "member",
        "graphql": { "query": "{ projects { edges { node { id } } } }" },
        "expect": { "json": { "data.projects.edges": { "type": "array" } } } }
    ]
  }

A step is "http" (base "site" = the web app, or "functions" = the app's API
functions, e.g. path "auth__request__api/config"; GET or HEAD only) or
"graphql" (query, variables). "as" signs in as a declared persona first
(a 15-minute TEST session; development only). "expect" takes status,
errorCode, noErrors (default true unless errorCode), bodyIncludes, and json:
dot paths ("data.items.0.id") mapped to a value or one matcher: exists,
equals, contains, endsWith, type, minLength.

On production (--env prod) there are no test sessions: steps with "as" and
GraphQL mutations are reported as skipped, and the owner signs in to check
what is behind sign-in. Never read sign-in codes from the database or sign
in as a real person's address.`,
        )
        .action(
            async (rawOptions: { project?: string; env: string; environment?: string; file?: string; step?: string }) => {
                const project = requireProjectId(rawOptions.project)
                const json = program.opts<{ json?: boolean }>().json === true
                const wantsProduction = parseVerifyMode(rawOptions.env)
                const file = loadVerifyFile(rawOptions.file, { required: true })!
                const steps = file.steps.filter(
                    (step) => rawOptions.step === undefined || step.name.includes(rawOptions.step),
                )
                if (steps.length === 0) {
                    throw new CliError(
                        `${file.path} has no steps${rawOptions.step === undefined ? "" : ` matching "${rawOptions.step}"`}. Add one per feature.`,
                        EXIT_USAGE,
                    )
                }
                const report = await runVerify({
                    project,
                    wantsProduction,
                    environment: rawOptions.environment,
                    file,
                    steps,
                    json,
                })
                if (!json) {
                    printLine(
                        `${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped (${report.target}, ${report.environmentId})`,
                    )
                }
                if (report.failed > 0) {
                    // --json: the report rides in the error object's
                    // "details", so stdout stays exactly one JSON value.
                    throw new CliError(
                        `${report.failed} verify step(s) failed. Check \`spaceboy logs\` for the app's side.`,
                        EXIT_FAILURE,
                        undefined,
                        undefined,
                        json ? report : undefined,
                    )
                }
                if (json) {
                    printJson(report)
                }
            },
        )

    registerPersonaCommands(program, app)
    registerTokenCommands(program, app)
}

const createAccessTokenMutation = `mutation SpaceboyCreateAccessToken($input: CreateAccessTokenInput!) {
    createAccessToken(input: $input) {
        secret
        accessToken { id name displayPrefix readOnly operator expiresTime }
    }
}`

const accessTokensQuery = `query SpaceboyAccessTokens {
    accessTokens { id name displayPrefix readOnly operator status createdTime expiresTime lastUsedTime }
}`

const revokeAccessTokenMutation = `mutation SpaceboyRevokeAccessToken($input: RevokeAccessTokenInput!) {
    revokeAccessToken(input: $input) { id name status revokedTime }
}`

interface AppTokenRow {
    id: string
    name: string
    displayPrefix: string
    readOnly: boolean
    operator: boolean
    status?: string
    expiresTime: string
    lastUsedTime?: string | null
}

interface TokenCommandOptions {
    project?: string
    environment?: string
    persona?: string
    file?: string
    email?: string
}

/**
 * `app token create|list|revoke`: personal access tokens on the development
 * app (the app's docs/clients.md), for scripts, bots and desktop tools in
 * development. They call the app's own access-token mutations as the user
 * kept by `app signin --code`, or as a test persona (whose tokens work only
 * on development). Production tokens are made by the user in the app's
 * Settings, never here.
 */
function registerTokenCommands(program: Command, app: Command): void {
    const token = app
        .command("token")
        .description("Personal access tokens on the deployed development app, for scripts, bots and desktop tools (development only)")

    const withTarget = (command: Command): Command =>
        command
            .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
            .option("--environment <environment>", "Target a specific development environment: an id, or development")
            .option("--persona <name>", "As this test persona from spaceboy.verify.json (default: the kept `app signin` user, else the default persona)")
            .option("--file <path>", "Personas file (default: ./spaceboy.verify.json)")
            .option("--email <email>", "Use the app sign-in kept for this address (`app signin --code`)")

    withTarget(token.command("create"))
        .description("Create a token and print its secret once (`sbat_...`); send it as `Authorization: Bearer <secret>`")
        .requiredOption("--name <name>", "What will use the token (\"nightly export\"), 1 to 80 characters")
        .option("--days <days>", "Days until it expires, 1 to 365 (default 90); a test persona's token at most 7 (1 for an operator persona)")
        .option("--read-only", "Refuse every mutation made with the token")
        .option("--operator", "Operator token (only an operator persona or user may create one)")
        .action(async (rawOptions: TokenCommandOptions & { name: string; days?: string; readOnly?: boolean; operator?: boolean }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const days = rawOptions.days === undefined ? undefined : Number(rawOptions.days)
            if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) {
                throw new CliError("--days must be a whole number from 1 to 365.", EXIT_USAGE)
            }
            const data = await callAppForToken<{ createAccessToken: { secret: string; accessToken: AppTokenRow } }>(
                rawOptions,
                createAccessTokenMutation,
                {
                    input: {
                        name: rawOptions.name,
                        expiresInDays: days,
                        readOnly: rawOptions.readOnly === true,
                        operator: rawOptions.operator === true,
                    },
                },
            )
            const created = data.createAccessToken
            if (json) {
                printJson(created)
                return
            }
            printLine(`token:      ${created.secret}`)
            printLine(`id:         ${created.accessToken.id}`)
            printLine(`name:       ${created.accessToken.name}`)
            printLine(`access:     ${created.accessToken.readOnly ? "read-only" : "read-write"}${created.accessToken.operator ? ", operator" : ""}`)
            printLine(`expires:    ${created.accessToken.expiresTime}`)
            printDiagnostic("Shown once: keep it in an environment variable or the keychain, never in git. A bot should have its own user.")
        })

    withTarget(token.command("list"))
        .description("List the caller's tokens (never their secrets)")
        .action(async (rawOptions: TokenCommandOptions) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await callAppForToken<{ accessTokens: AppTokenRow[] }>(rawOptions, accessTokensQuery, {})
            if (json) {
                printJson(data.accessTokens)
                return
            }
            if (data.accessTokens.length === 0) {
                printLine("No access tokens.")
                return
            }
            for (const row of data.accessTokens) {
                printLine(
                    `${row.id}  ${row.displayPrefix}…  ${row.status ?? ""}  ${row.readOnly ? "read-only" : "read-write"}${row.operator ? ", operator" : ""}  ` +
                        `last used ${row.lastUsedTime ?? "never"}  expires ${row.expiresTime}  ${row.name}`,
                )
            }
        })

    withTarget(token.command("revoke"))
        .description("Revoke one of the caller's tokens by id (aatk_...)")
        .argument("<id>", "The token id from `app token list`")
        .action(async (id: string, rawOptions: TokenCommandOptions) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await callAppForToken<{ revokeAccessToken: AppTokenRow & { revokedTime?: string } }>(
                rawOptions,
                revokeAccessTokenMutation,
                { input: { objectId: id } },
            )
            if (json) {
                printJson(data.revokeAccessToken)
                return
            }
            printSuccess(`Revoked ${data.revokeAccessToken.id} (${data.revokeAccessToken.name}).`)
        })
}

/** Runs one access-token operation on the development app; GraphQL errors become a CliError. */
async function callAppForToken<T>(
    rawOptions: TokenCommandOptions,
    query: string,
    variables: Record<string, unknown>,
): Promise<T> {
    const project = requireProjectId(rawOptions.project)
    const kept = rawOptions.persona === undefined ? await keptAppSession({ ...rawOptions, project }) : undefined
    const session =
        kept ??
        (await mintDevAppSession({
            project,
            environment: rawOptions.environment,
            persona: personaInput(rawOptions.persona, loadVerifyFile(rawOptions.file)),
        }))
    const result = await sendAppGraphql(session, query, variables)
    const errors = (result.errors ?? []) as Array<{ message?: string; extensions?: { code?: string } }>
    const first = errors[0]
    if (first !== undefined) {
        const unknownField = /Cannot query field "(accessTokens|createAccessToken|revokeAccessToken)"/.test(first.message ?? "")
        const code = first.extensions?.code
        // FAILED_PRECONDITION from createAccessToken: a read-write or
        // longer-than-30-day token needs a sign-in in the last 10 minutes.
        const signInAgain =
            code === "FAILED_PRECONDITION" && kept !== undefined
                ? ` Sign in again (spaceboy app signin --project ${project} --email ${kept.email} --send-code) and retry, or use --persona for a development test token.`
                : ""
        throw new CliError(
            unknownField
                ? "The app's starter predates access tokens. Upgrade the starter (spaceboy kernel upgrade) and push."
                : `The app refused: ${first.message ?? "unknown error"}${code ? ` (${code})` : ""}${signInAgain}`,
            EXIT_FAILURE,
        )
    }
    return result.data as T
}

/**
 * `app personas reset` and `app test-sessions enable|disable`: housekeeping
 * for test personas on the development app.
 */
function registerPersonaCommands(program: Command, app: Command): void {
    const personas = app.command("personas").description("Test personas on the deployed development app")
    personas
        .command("reset")
        .description(
            "Delete the app users (and, where the app's persona seed says how, the data) of the test personas, on the development app only; the next sign-in starts fresh",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--environment <environment>", "Target a specific development environment: an id, or development")
        .option("--file <path>", "Personas file (default: ./spaceboy.verify.json)")
        .option("--persona <name...>", "Only these personas (default: every declared persona and test-user)")
        .action(async (rawOptions: { project?: string; environment?: string; file?: string; persona?: string[] }) => {
            const project = requireProjectId(rawOptions.project)
            const json = program.opts<{ json?: boolean }>().json === true
            const file = loadVerifyFile(rawOptions.file)
            const names = rawOptions.persona ?? [...new Set([...Object.keys(file?.personas ?? {}), DEFAULT_PERSONA])]
            const results: Array<{ persona: string; reset: boolean; error?: string }> = []
            for (const name of names) {
                try {
                    // A test session exists only on development, so this
                    // can never touch production.
                    const session = await mintDevAppSession({
                        project,
                        environment: rawOptions.environment,
                        persona: personaInput(name, file),
                    })
                    const result = await sendAppGraphql(session, "mutation { resetTestPersona }", undefined)
                    const code = (result.errors?.[0] as { extensions?: { code?: string } } | undefined)?.extensions?.code
                    results.push(
                        result.errors && result.errors.length > 0
                            ? { persona: name, reset: false, error: code ?? "the app refused" }
                            : { persona: name, reset: true },
                    )
                } catch (error) {
                    results.push({ persona: name, reset: false, error: error instanceof Error ? error.message : String(error) })
                }
            }
            if (json) {
                printJson({ project, personas: results })
            } else {
                for (const result of results) {
                    if (result.reset) {
                        printSuccess(`Reset ${result.persona}.`)
                    } else {
                        printFailure(`Could not reset ${result.persona}: ${result.error}`)
                    }
                }
            }
            if (results.some((result) => !result.reset)) {
                throw new CliError(
                    "Some personas were not reset (an app on a starter older than test personas has no reset: spaceboy kernel upgrade).",
                    EXIT_FAILURE,
                )
            }
        })

    const testSessions = app
        .command("test-sessions")
        .description("Turn test sessions on or off for the development environment (organisation owners and admins)")
    for (const [verb, enabled] of [
        ["disable", false],
        ["enable", true],
    ] as const) {
        testSessions
            .command(verb)
            .description(
                enabled
                    ? "Let the platform mint test sessions for the development environment again"
                    : "Stop the platform minting test sessions for the development environment (sessions already minted expire within 15 minutes)",
            )
            .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
            .option("--environment <environment>", "Target a specific development environment: an id, or development")
            .action(async (rawOptions: { project?: string; environment?: string }) => {
                const project = requireProjectId(rawOptions.project)
                const json = program.opts<{ json?: boolean }>().json === true
                const data = await graphqlRequest<SetTestSessionsEnabledData>(setTestSessionsEnabledMutation, {
                    input: { projectId: project, environmentId: rawOptions.environment, enabled },
                })
                const setting = data.userDidSetTestSessionsEnabled
                if (json) {
                    printJson(setting)
                    return
                }
                printSuccess(
                    `Test sessions are ${setting.enabled ? "on" : "off"} for ${setting.environmentId}. Personas recorded at the last deploy: ${
                        setting.personas.map((persona) => persona.name).join(", ") || "(none; test-user only)"
                    }`,
                )
                if (setting.sourceError) {
                    printDiagnostic(`spaceboy.verify.json was not usable at the last deploy: ${setting.sourceError}`)
                }
            })
    }
}

/** One step's outcome, as printed and in --json. */
export interface VerifyStepResult {
    name: string
    as?: string
    status: "pass" | "fail" | "skipped"
    httpStatus?: number
    durationMs: number
    failures: string[]
    reason?: string
}

export interface VerifyReport {
    ok: boolean
    target: "development" | "production"
    environmentId: string
    passed: number
    failed: number
    skipped: number
    steps: VerifyStepResult[]
}

function parseVerifyMode(mode: string): boolean {
    const normalized = mode.trim().toLowerCase()
    if (normalized === "dev" || normalized === "development") {
        return false
    }
    if (normalized === "prod" || normalized === "production") {
        return true
    }
    throw new CliError(`Unknown environment mode "${mode}". Use dev or prod.`, EXIT_USAGE)
}

/** The persona to mint for: declared in the file, or the default; anything else is a usage error. */
function personaInput(
    name: string | undefined,
    file: VerifyFile | undefined,
): { name: string; roles?: string[]; displayName?: string } | undefined {
    if (name === undefined) {
        return undefined
    }
    const declared = file?.personas[name]
    if (declared !== undefined) {
        return { name, roles: declared.roles, displayName: declared.displayName }
    }
    if (name === DEFAULT_PERSONA) {
        return { name }
    }
    throw new CliError(
        `Persona "${name}" is not declared in ${file?.path ?? "spaceboy.verify.json"}. Add it under "personas" with its roles.`,
        EXIT_USAGE,
    )
}

async function runVerify(request: {
    project: string
    /** Which environment to look up when no id is given; never decides the rules. */
    wantsProduction: boolean
    environment?: string
    file: VerifyFile
    steps: VerifyStep[]
    json: boolean
}): Promise<VerifyReport> {
    const environmentId = await resolveDeployedEnvironmentId({
        project: request.project,
        target: request.wantsProduction ? "production" : "development",
        environment: request.environment,
    })
    const infrastructure = (
        await graphqlRequest<EnvironmentInfrastructureData>(environmentInfrastructureQuery, {
            input: { environmentId },
        })
    ).environmentInfrastructure
    const siteUrl = infrastructure?.hostingUrl ?? null
    const graphqlUrl = infrastructure?.graphqlUrl ?? null
    // Production rules follow the environment's real mode as the platform
    // records it, never the --env flag: anything not known to be a
    // development environment is treated as production.
    const production = infrastructure?.environmentMode !== "DEVELOPMENT"
    const sessions = new Map<string, Promise<GqlDevAppSession>>()
    const sessionFor = (persona: string): Promise<GqlDevAppSession> => {
        let session = sessions.get(persona)
        if (session === undefined) {
            session = mintDevAppSession({
                project: request.project,
                environment: environmentId,
                persona: personaInput(persona, request.file),
            })
            sessions.set(persona, session)
        }
        return session
    }
    const results: VerifyStepResult[] = []
    for (const step of request.steps) {
        const result = await runStep(step, {
            production,
            siteUrl,
            graphqlUrl,
            sessionFor,
        })
        results.push(result)
        if (!request.json) {
            const label = `${step.name}${step.as ? ` [as ${step.as}]` : ""}`
            if (result.status === "pass") {
                printSuccess(`PASS  ${label} (${result.durationMs} ms)`)
            } else if (result.status === "skipped") {
                printLine(`SKIP  ${label}: ${result.reason ?? ""}`)
            } else {
                printFailure(`FAIL  ${label}: ${result.failures.join("; ")}`)
            }
        }
    }
    const count = (status: VerifyStepResult["status"]): number => results.filter((r) => r.status === status).length
    return {
        ok: count("fail") === 0,
        target: production ? "production" : "development",
        environmentId,
        passed: count("pass"),
        failed: count("fail"),
        skipped: count("skipped"),
        steps: results,
    }
}

async function runStep(
    step: VerifyStep,
    context: {
        production: boolean
        siteUrl: string | null
        graphqlUrl: string | null
        sessionFor: (persona: string) => Promise<GqlDevAppSession>
    },
): Promise<VerifyStepResult> {
    const base = { name: step.name, as: step.as }
    const startedAt = Date.now()
    const skipped = (reason: string): VerifyStepResult => ({ ...base, status: "skipped", durationMs: 0, failures: [], reason })
    const failed = (failure: string): VerifyStepResult => ({
        ...base,
        status: "fail",
        durationMs: Date.now() - startedAt,
        failures: [failure],
    })
    if (context.production && step.as !== undefined) {
        return skipped("production has no test sessions; the owner signs in to check this")
    }
    if (context.production && step.graphql !== undefined) {
        const kind = classifyGraphqlDocument(step.graphql.query)
        if (kind !== "query") {
            return skipped(`only single query operations run against production (this is ${kind === "multiple" ? "several operations" : `a ${kind}`})`)
        }
    }
    if (context.production && step.http !== undefined && step.http.method !== "GET" && step.http.method !== "HEAD") {
        return skipped("only GET and HEAD run against production")
    }
    let session: GqlDevAppSession | undefined
    if (step.as !== undefined) {
        try {
            session = await context.sessionFor(step.as)
        } catch (error) {
            return failed(`could not get a test session: ${error instanceof Error ? error.message : String(error)}`)
        }
    }
    let url: string
    if (step.graphql !== undefined) {
        const target = session?.graphqlUrl ?? context.graphqlUrl
        if (!target) {
            return failed("the environment has no deployed API")
        }
        url = target
    } else if (step.http!.base === "site") {
        if (!context.siteUrl) {
            return failed("the environment has no deployed site")
        }
        url = `${context.siteUrl.replace(/\/$/, "")}${step.http!.path}`
    } else {
        const graphql = session?.graphqlUrl ?? context.graphqlUrl
        const suffix = "graphql__request__api"
        if (!graphql || !graphql.replace(/\/$/, "").endsWith(suffix)) {
            return failed("cannot find the app's functions address")
        }
        url = `${graphql.replace(/\/$/, "").slice(0, -suffix.length)}${step.http!.path.replace(/^\//, "")}`
    }
    const expectedOrigin = originOf(step.http?.base === "site" ? context.siteUrl : (session?.graphqlUrl ?? context.graphqlUrl))
    if (expectedOrigin === undefined || originOf(url) !== expectedOrigin) {
        return failed("the step's address is not on the app's own host")
    }
    const headers: Record<string, string> = {}
    if (session !== undefined) {
        headers["authorization"] = `${session.tokenType} ${session.accessToken}`
    }
    let response: StepResponse
    try {
        response = await fetchStep(url, step, headers)
    } catch (error) {
        return failed(error instanceof Error ? error.message : String(error))
    }
    const failures = checkStepResponse(step, response)
    return {
        ...base,
        status: failures.length === 0 ? "pass" : "fail",
        httpStatus: response.status,
        durationMs: Date.now() - startedAt,
        failures,
    }
}

/**
 * One request, retried while a fresh deploy is still becoming reachable
 * (network errors, 502/503/504, or an HTML page where GraphQL JSON belongs),
 * for at most appRequestRetry.totalMs.
 */
function originOf(url: string | null | undefined): string | undefined {
    if (!url) return undefined
    try {
        return new URL(url).origin
    } catch {
        return undefined
    }
}

/**
 * Redirects are never followed (a 3xx is the step's response): a probe must
 * not carry a session, or report content, from anywhere but the app's own
 * host. Error text names the status, never the body.
 */
async function fetchStep(url: string, step: VerifyStep, headers: Record<string, string>): Promise<StepResponse> {
    const startedAt = Date.now()
    for (;;) {
        let problem: string
        try {
            const init: RequestInit =
                step.graphql !== undefined
                    ? {
                          method: "POST",
                          headers: { ...headers, "content-type": "application/json" },
                          body: JSON.stringify({ query: step.graphql.query, variables: step.graphql.variables }),
                          redirect: "manual",
                      }
                    : { method: step.http!.method, headers, redirect: "manual" }
            const response = await fetch(url, init)
            const text = typeof response.text === "function" ? await response.text() : JSON.stringify(await response.json())
            let json: unknown
            try {
                json = text === "" ? undefined : JSON.parse(text)
            } catch {
                json = undefined
            }
            const unreachable =
                [502, 503, 504].includes(response.status) || (step.graphql !== undefined && json === undefined)
            if (!unreachable) {
                return { status: response.status, text, json }
            }
            problem = `HTTP ${response.status}${json === undefined ? ", not JSON" : ""}`
        } catch (error) {
            problem = error instanceof Error ? error.name : "network error"
        }
        if (Date.now() - startedAt + appRequestRetry.intervalMs >= appRequestRetry.totalMs) {
            throw new Error(`not answering (${problem}) after ${Math.round(appRequestRetry.totalMs / 1000)} s`)
        }
        await new Promise((resolveSleep) => setTimeout(resolveSleep, appRequestRetry.intervalMs))
    }
}

/** What `app request` needs to call the app: both session kinds have it. */
interface AppCallSession {
    accessToken: string
    tokenType: string
    graphqlUrl: string
}

/** A session from the app's own sign-in, kept between commands (0600, beside the CLI config). */
interface KeptAppSession extends AppCallSession {
    projectId: string
    environmentId: string
    email: string
    refreshToken: string
    /** Epoch milliseconds. */
    expiresAt: number
    authUrl: string
}

function appSessionsPath(): string {
    return join(dirname(configPath()), "app-sessions.json")
}

function readAppSessions(): Record<string, KeptAppSession> {
    try {
        return JSON.parse(readFileSync(appSessionsPath(), "utf8")) as Record<string, KeptAppSession>
    } catch {
        return {}
    }
}

function writeAppSessions(sessions: Record<string, KeptAppSession>): void {
    const path = appSessionsPath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(sessions, null, 2)}\n`, { mode: 0o600 })
}

function forgetAppSession(projectId: string): boolean {
    const sessions = readAppSessions()
    if (sessions[projectId] === undefined) {
        return false
    }
    delete sessions[projectId]
    writeAppSessions(sessions)
    return true
}

/**
 * The starter's sign-in service is the function beside its GraphQL API
 * (`<prefix>__auth__request__api`, the same address the platform gives the
 * app as AUTH_PUBLIC_URL).
 */
export function appAuthUrl(graphqlUrl: string): string {
    const suffix = "__graphql__request__api"
    const trimmed = graphqlUrl.replace(/\/$/, "")
    if (!trimmed.endsWith(suffix)) {
        throw new CliError(
            `Cannot find the app's sign-in service from its API address (${graphqlUrl}); sign in through the app's web page instead.`,
        )
    }
    return `${trimmed.slice(0, -suffix.length)}__auth__request__api`
}

async function postAppAuth(authUrl: string, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let response: Response
    try {
        response = await fetch(`${authUrl}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        })
    } catch (error) {
        throw new CliError(
            `Could not reach the app's sign-in service at ${authUrl}: ${error instanceof Error ? error.message : String(error)}`,
        )
    }
    let parsed: Record<string, unknown> = {}
    try {
        parsed = (await response.json()) as Record<string, unknown>
    } catch {
        // Handled below: a non-JSON answer is only acceptable on success.
    }
    if (response.status < 200 || response.status >= 300) {
        const error = parsed["error"] as { message?: string } | undefined
        throw new CliError(
            `The app's sign-in service refused (HTTP ${response.status})${error?.message ? `: ${error.message}` : "."}`,
        )
    }
    return parsed
}

/** `app signin --send-code` / `--code`: the app's own emailed-code sign-in. */
async function signInThroughApp(
    options: { project: string; environment?: string; email?: string; sendCode?: boolean; code?: string },
    json: boolean,
): Promise<void> {
    const email = options.email?.trim().toLowerCase()
    if (!email) {
        throw new CliError("Pass --email <address>: the mailbox the app emails its sign-in code to.", EXIT_USAGE)
    }
    if (options.sendCode === true && options.code !== undefined) {
        throw new CliError("Use --send-code first, then --code <code> with the code from the email.", EXIT_USAGE)
    }
    // The mint names the environment and its API address (and checks that
    // the caller may probe this project); its token is not used here.
    const target = await mintDevAppSession({ project: options.project, environment: options.environment })
    const authUrl = appAuthUrl(target.graphqlUrl)
    const finish = `spaceboy app signin --project ${options.project} --email ${email} --code <code>`
    let code = options.code
    if (options.sendCode === true) {
        const requestedAt = Date.now()
        try {
            await postAppAuth(authUrl, "/otp", { email })
        } catch (error) {
            // The app answers anonymous callers generically on purpose; the
            // platform's mail log, read as the owner, has the real reason.
            throw await withMailLogReason(error, target.environmentId, email)
        }
        if (!isReservedTestAddress(email)) {
            if (json) {
                printJson({ event: "code_sent", email, environmentId: target.environmentId, next: finish })
                return
            }
            printSuccess(`The app emailed a sign-in code to ${email}.`)
            printLine(`Finish with: ${finish}`)
            return
        }
        // A reserved test address: the platform kept the code in this
        // development environment's test inbox; read it and finish here.
        code = await waitForTestInboxCode(target.environmentId, email, requestedAt)
        if (!json) {
            printLine(`Read the code for ${email} from the development test inbox (nothing was mailed).`)
        }
    }
    const result = await postAppAuth(authUrl, "/verify", { email, code })
    if (result["mfa_required"] === true) {
        throw new CliError("This app user has two-step sign-in turned on, which the CLI cannot complete. Use another address.")
    }
    const accessToken = result["access_token"]
    const refreshToken = result["refresh_token"]
    if (typeof accessToken !== "string" || typeof refreshToken !== "string") {
        throw new CliError("The app's sign-in service answered without a session.")
    }
    const expiresInSeconds = typeof result["expires_in"] === "number" ? result["expires_in"] : 3600
    const kept: KeptAppSession = {
        projectId: options.project,
        environmentId: target.environmentId,
        email,
        accessToken,
        tokenType: "bearer",
        refreshToken,
        expiresAt: Date.now() + expiresInSeconds * 1000,
        authUrl,
        graphqlUrl: target.graphqlUrl,
    }
    writeAppSessions({ ...readAppSessions(), [options.project]: kept })
    if (json) {
        printJson({
            accessToken,
            tokenType: "bearer",
            expiresInSeconds,
            email,
            graphqlUrl: target.graphqlUrl,
            environmentId: target.environmentId,
            appUser: true,
        })
        return
    }
    printSuccess(`Signed in to the app as ${email}; \`spaceboy app request\` for ${options.project} now runs as this user.`)
    printLine(`endpoint:    ${target.graphqlUrl}`)
    printLine(`environment: ${target.environmentId}`)
}

/** How long `app signin --send-code` waits for a test-inbox code to appear. */
export const testInboxWait = { intervalMs: 1_000, totalMs: 20_000 }

async function waitForTestInboxCode(environmentId: string, email: string, requestedAt: number): Promise<string> {
    const account = await resolveAccount()
    const deadline = Date.now() + testInboxWait.totalMs
    for (;;) {
        // Clock skew between this machine and the platform: allow a minute.
        // Older codes are not read (a read deletes the code on the platform).
        const since = requestedAt - 60_000
        const entries = await fetchTestInbox(account.id, environmentId, { email, limit: "5", since })
        const fresh = entries.find((entry) => entry.code !== null && Date.parse(entry.createdTime) >= since)
        if (fresh?.code) {
            return fresh.code
        }
        if (Date.now() >= deadline) {
            throw new CliError(
                `The app accepted the request, but no code for ${email} reached the development test inbox. ` +
                    `Check \`spaceboy mail log --search ${email} --json\` (an app on a starter without the platform mail gateway sends no test-inbox mail).`,
            )
        }
        await new Promise((resolve) => setTimeout(resolve, testInboxWait.intervalMs))
    }
}

/**
 * Adds the platform's reason for the newest sign-in message to `email`
 * (state, machine-readable reason, what to do) to a refused send-code.
 */
async function withMailLogReason(error: unknown, environmentId: string, email: string): Promise<unknown> {
    if (!(error instanceof CliError)) {
        return error
    }
    try {
        const account = await resolveAccount()
        const data = await graphqlRequest<MailMessagesData>(mailMessagesQuery, {
            input: { accountId: account.id, environmentId, direction: "outbound", search: email, limit: 1 },
        })
        const latest = data.mailMessages.messages.find((message) => message.kind === "auth" && message.to.includes(email))
        if (latest === undefined || latest.reason === undefined || latest.reason === null) {
            return error
        }
        const mail = { state: latest.state, reason: latest.reason, detail: latest.detail ?? null, mailMessageId: latest.id }
        return new CliError(
            `${error.message} The platform's mail log says: ${latest.state} (${latest.reason})${latest.detail ? `: ${latest.detail}` : "."}` +
                (isReservedTestAddress(email) ? "" : " To test sign-in without a real mailbox, use a test address such as rider@example.com."),
            error.exitCode,
            undefined,
            undefined,
            { mail },
        )
    } catch {
        return error
    }
}

/**
 * The kept app sign-in for this project, refreshed when its access token
 * has run out; undefined when there is none (or it is for another
 * environment or address than the one asked for).
 */
async function keptAppSession(options: {
    project: string
    environment?: string
    email?: string
}): Promise<KeptAppSession | undefined> {
    const kept = readAppSessions()[options.project]
    if (
        kept === undefined ||
        (options.environment !== undefined && options.environment !== kept.environmentId) ||
        (options.email !== undefined && options.email.trim().toLowerCase() !== kept.email)
    ) {
        return undefined
    }
    if (kept.expiresAt > Date.now() + 30_000) {
        return kept
    }
    try {
        const result = await postAppAuth(kept.authUrl, "/token", {
            grant_type: "refresh_token",
            refresh_token: kept.refreshToken,
        })
        if (typeof result["access_token"] !== "string" || typeof result["refresh_token"] !== "string") {
            throw new CliError("no session")
        }
        const refreshed: KeptAppSession = {
            ...kept,
            accessToken: result["access_token"],
            refreshToken: result["refresh_token"],
            expiresAt: Date.now() + (typeof result["expires_in"] === "number" ? result["expires_in"] : 3600) * 1000,
        }
        writeAppSessions({ ...readAppSessions(), [options.project]: refreshed })
        return refreshed
    } catch {
        forgetAppSession(options.project)
        throw new CliError(
            `The app sign-in kept for ${options.project} has expired. Sign in again: spaceboy app signin --project ${options.project} --email ${kept.email} --send-code`,
        )
    }
}

async function mintDevAppSession(options: {
    project: string
    environment?: string
    persona?: { name: string; roles?: string[]; displayName?: string }
}): Promise<GqlDevAppSession> {
    // development/dev: the caller's own development environment, which the
    // mint picks when no id is given. Test sessions exist only on development.
    const alias = options.environment === undefined ? undefined : environmentAlias(options.environment)
    if (alias === "PRODUCTION") {
        throw new CliError("Test sessions exist only on development environments; pass --environment development or an environment id.", EXIT_USAGE)
    }
    const data = await graphqlRequest<MintDevAppSessionData>(mintDevAppSessionMutation, {
        input: {
            projectId: options.project,
            environmentId: alias === "DEVELOPMENT" ? undefined : options.environment,
            persona: options.persona,
        },
    })
    return data.mintDevAppSession
}

/**
 * Sends the document to the deployed app's own GraphQL endpoint (not the
 * platform). For about a minute after a first deploy the endpoint is not
 * public yet and answers 401/403/404 with an HTML page; that, and a 5xx
 * from a cold start, is retried with one clear line rather than surfaced.
 */
async function sendAppGraphql(
    session: AppCallSession,
    query: string,
    variables: Record<string, unknown> | undefined,
    retry: { hint?: string } = {},
): Promise<{ data?: unknown; errors?: unknown[] }> {
    const startedAt = Date.now()
    const observed: AppAnswer[] = []
    for (;;) {
        let answer: AppAnswer
        try {
            const response = await fetch(session.graphqlUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `${session.tokenType} ${session.accessToken}`,
                },
                body: JSON.stringify({ query, variables }),
            })
            try {
                return (await response.json()) as { data?: unknown; errors?: unknown[] }
            } catch {
                answer = { status: response.status }
            }
        } catch (error) {
            answer = { network: error instanceof Error ? error.message : String(error) }
        }
        observed.push(answer)
        if (Date.now() - startedAt + appRequestRetry.intervalMs >= appRequestRetry.totalMs) {
            throw new CliError(
                `The deployed app at ${session.graphqlUrl} did not answer as an API for ${Math.round(appRequestRetry.totalMs / 1000)} s: ${describeAnswers(observed)}. ` +
                    likelyCause(observed, retry.hint),
            )
        }
        if (observed.length === 1) {
            printDiagnostic(
                `The app answered ${describeAnswers([answer])}; retrying for up to ${Math.round(appRequestRetry.totalMs / 1000)} s...`,
            )
        }
        await new Promise((resolveSleep) => setTimeout(resolveSleep, appRequestRetry.intervalMs))
    }
}

/** One attempt that got no GraphQL answer: an HTTP status with a non-JSON body, or a network error. */
type AppAnswer = { status: number; network?: undefined } | { network: string; status?: undefined }

/** What the attempts saw, counted ("12 x HTTP 401 with a non-GraphQL page"). */
export function describeAnswers(observed: AppAnswer[]): string {
    const counts = new Map<string, number>()
    for (const answer of observed) {
        const key = answer.status !== undefined ? `HTTP ${answer.status} with a non-GraphQL page` : `no response (${answer.network})`
        counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return [...counts.entries()].map(([key, count]) => (observed.length === 1 ? key : `${count} x ${key}`)).join(", ")
}

/**
 * The likely cause of what was seen, said as a likelihood: the CLI cannot
 * see in front of the app, so it names what fits the answers and the
 * command that tells them apart.
 */
export function likelyCause(observed: AppAnswer[], signinHint?: string): string {
    const statuses = new Set(observed.map((answer) => answer.status))
    const denied = [...statuses].every((status) => status === 401 || status === 403)
    if (denied) {
        return (
            "A 401/403 page that is not GraphQL comes from the access check in front of the app, not from the app itself. " +
            "It fits a test session the endpoint did not accept" +
            (signinHint ? ` (get a fresh one: ${signinHint})` : " (sign in again)") +
            ", or an environment deployed under a minute ago (`spaceboy deploys` shows when the latest deploy finished)."
        )
    }
    if ([...statuses].every((status) => status === 404)) {
        return "The endpoint is not there: check the latest deploy with `spaceboy deploys`."
    }
    if ([...statuses].every((status) => status === undefined || status >= 500)) {
        return "The app is failing or still starting: see `spaceboy logs`, and `spaceboy deploys` for the latest deploy."
    }
    return "Check the latest deploy with `spaceboy deploys` and the app's logs with `spaceboy logs`."
}

/** Only dev environments are probe targets; the platform refuses production too. */
function assertDevMode(mode: string): void {
    const normalized = mode.trim().toLowerCase()
    if (normalized === "dev" || normalized === "development") {
        return
    }
    if (normalized === "prod" || normalized === "production") {
        throw new CliError(
            "Production apps hold real user data and are never probe targets. Use --env dev.",
            EXIT_USAGE,
        )
    }
    throw new CliError(`Unknown environment mode "${mode}". Only dev is supported.`, EXIT_USAGE)
}

/** A literal value, or the contents of a file when the arg starts with "@". */
function readArgOrFile(value: string, label: string): string {
    if (!value.startsWith("@")) {
        return value
    }
    const path = value.slice(1)
    try {
        return readFileSync(path, "utf8")
    } catch (error) {
        throw new CliError(
            `Could not read the ${label} file ${path}: ${
                error instanceof Error ? error.message : String(error)
            }`,
            EXIT_USAGE,
        )
    }
}

function parseVariables(raw: string | undefined): Record<string, unknown> | undefined {
    if (raw === undefined) {
        return undefined
    }
    const text = readArgOrFile(raw, "variables")
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch (error) {
        throw new CliError(
            `--variables is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            EXIT_USAGE,
        )
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new CliError("--variables must be a JSON object.", EXIT_USAGE)
    }
    return parsed as Record<string, unknown>
}
