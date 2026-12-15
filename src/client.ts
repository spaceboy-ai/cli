import {
    CliError,
    EXIT_AUTH,
    EXIT_FAILURE,
    EXIT_FORBIDDEN,
    EXIT_PAUSED,
    TransientApiError,
    isTransientHttpStatus,
} from "./errors.js"
import { resolveApiUrl, resolveConfig } from "./config.js"
import {
    CreateUsageTopUpCheckoutSessionData,
    CurrentUserData,
    PollCliLoginData,
    UsageSummaryData,
    createUsageTopUpCheckoutSessionMutation,
    currentUserQuery,
    pollCliLoginMutation,
    usageSummaryQuery,
} from "./operations.js"
import { PersonApprovalRefusal, personApprovalRefusalOf, waitForPersonApproval } from "./personApproval.js"
import { personChoiceFor, PersonOption } from "./personChoice.js"
import { printDiagnostic } from "./output.js"
import { CLI_VERSION, compareVersions } from "./version.js"

interface GraphqlErrorShape {
    message: string
    extensions?: {
        code?: string
        usage?: UsageExtension
        usageBilling?: UsageBillingRefusal
        /** The publish-coverage refusal in structured form (newer servers). */
        publishRequired?: { code: "PUBLISH_REQUIRED"; offering: "SITE" | "APP" }
        ciRed?: CiRedRefusal
        /** The environment already has a deploy in flight (whenBusy REFUSE). */
        deployInProgress?: DeployInProgressRefusal
        /** The platform's security-hold refusal (server Config/CustomerCodePause.ts). */
        customerCodePaused?: CustomerCodePausedRefusal
        /** Why App Store Connect refused a key (INVALID_KEY, INSUFFICIENT_ACCESS, ...). */
        appleKeyRejection?: string
        /** A connections refusal (server Services/Connection): stable code, url, next command. */
        connectionRefusal?: { code: string; url?: string; nextCommand?: string; [key: string]: unknown }
        /** An action that destroys production data needs a person's approval (enforced by the server). */
        personApproval?: PersonApprovalRefusal
    }
}

/**
 * A deploy request that found the environment busy (server
 * EnvironmentDeployService deployInProgressRefusal): the deploy in flight
 * and the command that queues behind it. Carried as the --json error's
 * `details`.
 */
export interface DeployInProgressRefusal {
    code: "DEPLOY_IN_PROGRESS"
    deployId: string
    environmentId: string
    status: string
    stage: string | null
    trigger: string | null
    branch: string | null
    commitSha: string | null
    createdTime: string
    queuePosition: number
    next: string
}

/**
 * The production deploy gate's refusal when checks on main are red (server
 * EnvironmentDeployService ciRedRefusal): the exact commit, the failing run
 * and jobs, and the command that shows them. Carried verbatim as the --json
 * error's `details`.
 */
export interface CiRedRefusal {
    code: "CI_RED"
    branch: string
    headSha: string
    workflow: string
    runId: string
    runUrl: string | null
    conclusion: string
    failingJobs: { name: string; url: string | null; failingSteps?: string[] }[]
    /** The doc in the project repository that explains the checks (newer servers). */
    docs?: string
    next: string
}

/**
 * The CI_RED refusal as a human message: the failing jobs and steps, the run
 * URL, the doc and the next command. Built from the structured detail so it
 * reads the same whichever server wording arrived; a detail without jobs
 * (older servers, or the job listing failed) keeps the server's own message.
 */
export function describeCiRedRefusal(ciRed: CiRedRefusal, serverMessage: string): string {
    if (ciRed.failingJobs.length === 0) {
        return `${serverMessage}\nSee docs/project-checks.md in the project repository.`
    }
    const lines = [
        `Production was not deployed: checks on ${ciRed.branch} are red at ${ciRed.headSha.slice(0, 7)}.`,
        "Failing jobs:",
        ...ciRed.failingJobs.map((job) => {
            const steps = job.failingSteps?.length ? ` (failed step: ${job.failingSteps.join(", ")})` : ""
            return `  - ${job.name}${steps}${job.url ? ` ${job.url}` : ""}`
        }),
    ]
    if (ciRed.runUrl) {
        lines.push(`Run: ${ciRed.runUrl}`)
    }
    lines.push(
        `How checks work and how to fix them: ${ciRed.docs ?? "docs/project-checks.md"} in the project repository.`,
        `Fix them, push, and deploy again; details: ${ciRed.next}`,
    )
    return lines.join("\n")
}

/**
 * The platform pause on new deploys/builds/workspaces for an organisation
 * outside the temporary allowlist (server Config/CustomerCodePause.ts).
 * Refused at preflight, before any work starts. Exit code 5, distinct from
 * every failure the user can fix themselves.
 */
export interface CustomerCodePausedRefusal {
    code: "CUSTOMER_CODE_PAUSED"
    /** The door that refused (DEPLOY, WORKSPACE_SESSION, IOS_BUILD, ...). */
    path: string
    contact: string
}

/**
 * The usage-billing refusal (server UsageBillingService): what the action
 * costs, the checkout link for the one human step, or the exact flag or
 * command that clears it. Carried verbatim as the --json error's `details`.
 */
export interface UsageBillingRefusal {
    code:
        | "PAYMENT_REQUIRED"
        | "CHARGE_CONFIRMATION_REQUIRED"
        | "PAYMENT_PAST_DUE"
        | "FREE_DEVELOPMENT_LIMIT"
        | "PAYMENT_DECLINED"
        | "CAPACITY_IN_USE"
        | "NOT_PUBLISHED"
        /** Stripe charged, the change could not be completed, and the charge was (or is being) refunded. */
        | "CHARGE_REFUNDED"
        /** The owner requires a person to approve charges, or capped agent-approved charges this month. */
        | "CHARGE_APPROVAL_REQUIRED"
        /** The month's included deploy minutes are used (a ceiling, never charged). */
        | "DEPLOY_MINUTES_USED"
        /** Too many deploys in the last hour. */
        | "RATE_LIMITED"
        /** Not on this plan yet (app builds). */
        | "NOT_AVAILABLE"
        /** A guest account (no saved sign-in) cannot deploy: save the account first. */
        | "ACCOUNT_NOT_SAVED"
        /** The subscription is set to end: an owner or admin, signed in, resumes it (the billing page link) before anything new is charged. */
        | "CANCELLATION_SCHEDULED"
        /** Only a person signed in may do this (keys and agents may not): the billing page link is given. */
        | "PERSON_REQUIRED"
        /** The project used all of an included amount: new production deploys wait for capacity (serving continues; nothing charged or deleted). */
        | "CAPACITY_REQUIRED"
        /** The price cannot be shown, or billing is misconfigured: nothing charged; retry later. */
        | "BILLING_UNAVAILABLE"
        /** A change is still being confirmed with the provider: retry; never charged twice. */
        | "BILLING_PENDING"
        /** The project's shape cannot be read yet: nothing quoted or minted; retry in a minute. */
        | "PROJECT_NOT_READY"
        /** No card on the subscription: a person adds one in the card portal (`spaceboy billing manage`). */
        | "PAYMENT_METHOD_REQUIRED"
        /** Always-on: more functions named than one production environment may keep warm (`limit`). */
        | "ALWAYS_ON_LIMIT"
        /** App builds: paid credits must cover the build's longest run before it starts (`spaceboy topup`). */
        | "BUILD_CREDITS_REQUIRED"
        /** App builds: the organization already runs as many builds at once as it may. */
        | "BUILD_CONCURRENCY"
        /** App builds: the platform runs as many builds at once as it can; start again in a few minutes. */
        | "BUILD_CAPACITY"
    projectId: string
    amountUsd?: number
    /** BUILD_CREDITS_REQUIRED: what a build must have set aside, and what paid-in credit is usable for builds now. */
    neededUsd?: number
    availableUsd?: number
    currency?: "usd"
    /** "minute" for app builds, charged per runner minute (amountUsd is the per-minute price). */
    interval?: "month" | "minute"
    /** App builds (CHARGE_CONFIRMATION_REQUIRED): the longest one build can run, and the most it can cost (set aside before it starts). */
    maxMinutes?: number
    maxChargeUsd?: number
    checkoutUrl?: string
    nextCommand?: string
    blockingProjectId?: string
    billingPageUrl?: string
    url?: string
    retry?: string
    /** PAYMENT_REQUIRED: who the link is for, by name, how it renews and when the link expires. */
    projectName?: string
    organizationName?: string
    renews?: string
    expiresAt?: string
    /** PAYMENT_REQUIRED: the link already open for this project (no second checkout). */
    checkoutReused?: boolean
    /** PAYMENT_REQUIRED: the previous link expired unpaid; this one is new. */
    checkoutReplacedExpired?: boolean
    /** ALWAYS_ON_LIMIT: the most functions one production environment may keep warm. */
    limit?: number
    /** FREE_DEVELOPMENT_LIMIT (added by this CLI): the options only the person may choose between. */
    options?: PersonOption[]
}

/** Whether a CliError is a usage-billing refusal, and which one. */
export function usageBillingRefusalOf(error: unknown): UsageBillingRefusal | undefined {
    if (!(error instanceof CliError)) {
        return undefined
    }
    const details = error.details as { usageBilling?: UsageBillingRefusal } | undefined
    return details?.usageBilling
}

/** The smallest accepted top-up (whole USD) that covers a build's set-aside; $10 is the minimum accepted. */
function buildTopUpUsd(refusal: UsageBillingRefusal): number {
    const shortfall = Math.ceil((refusal.neededUsd ?? 0) - (refusal.availableUsd ?? 0))
    return Math.max(10, shortfall)
}

/**
 * Exit 4 (plan/payment) with the refusal's code as the --json error code, so
 * an agent branches on `error.code` and reads `error.details.usageBilling`
 * instead of parsing prose. A checkout link becomes an open_url action for
 * the human; everything else is a command the agent can run itself.
 */
function usageBillingError(message: string, refusal: UsageBillingRefusal): CliError {
    let action: CliError["action"]
    let text = message
    switch (refusal.code) {
        case "PAYMENT_REQUIRED":
            action = refusal.checkoutUrl ? { kind: "open_url", value: refusal.checkoutUrl } : undefined
            // Newer servers also put the link at the end of the message (for
            // older CLIs); it is shown once, on its own line.
            text =
                `${refusal.checkoutUrl ? message.replace(`: ${refusal.checkoutUrl}`, ".") : message}\n\n  ${refusal.checkoutUrl ?? refusal.billingPageUrl ?? ""}\n\n` +
                (refusal.projectId
                    ? `Then run \`spaceboy billing wait --project ${refusal.projectId}\` to wait for it (re-running the command returns this same link while it is open), or run \`spaceboy deploy --project ${refusal.projectId} --target production\`, which waits and deploys by itself.`
                    : "Then re-run the command: it returns this same link while it is open.")
            break
        case "PAYMENT_PAST_DUE":
        case "PAYMENT_DECLINED":
        case "CANCELLATION_SCHEDULED":
        case "PERSON_REQUIRED":
            action = refusal.billingPageUrl ? { kind: "open_url", value: refusal.billingPageUrl } : undefined
            text = `${message}${refusal.billingPageUrl ? `\n\n  ${refusal.billingPageUrl}` : ""}`
            break
        case "BUILD_CREDITS_REQUIRED": {
            // Servers before the amount was named send a bare `spaceboy topup`.
            const command = refusal.nextCommand === undefined || refusal.nextCommand === "spaceboy topup" ? `spaceboy topup ${String(buildTopUpUsd(refusal))}` : refusal.nextCommand
            action = { kind: "run_command", value: command }
            text = message.includes(`\`${command}\``) ? message : `${message}\n\nRun \`${command}\`, then start the build again.`
            refusal = { ...refusal, nextCommand: command }
            break
        }
        case "FREE_DEVELOPMENT_LIMIT": {
            // Only the person can choose (one option costs money, one deletes
            // data): no command is the next step, the options are listed.
            const options = personChoiceFor(refusal.code, refusal, refusal.projectId) ?? []
            action = undefined
            text = `${message}\n\nAsk your person which option they want; do not pick one yourself.`
            refusal = { ...refusal, nextCommand: undefined, options }
            break
        }
        default:
            action = refusal.nextCommand ? { kind: "run_command", value: refusal.nextCommand } : undefined
    }
    return new CliError(text, EXIT_FORBIDDEN, refusal.code, action, { usageBilling: refusal })
}

/** Structured remediation the server attaches to out-of-credits errors. */
interface UsageExtension {
    creditBalanceUsd: number
    planCreditBalanceUsd: number
    minimumTopUpUsd: number
    maximumTopUpUsd: number
    hasSavedPaymentMethod: boolean
    estimatedCostUsd?: number
}

interface GraphqlResponse<T> {
    data?: T
    errors?: GraphqlErrorShape[]
}

export interface GraphqlRequestOptions {
    /** Override the org header for this request (e.g. `orgs use` validation). */
    accountId?: string
    /**
     * Send no credentials at all: the device-login operations run before a
     * token exists (the device code inside the variables is the secret).
     */
    unauthenticated?: boolean
    /** Internal: this is already the retry without OPTIONAL_NEWER_FIELDS. */
    withoutNewerFields?: boolean
    /** Internal: the repeat of a request a person approved (x-spaceboy-approval-token). */
    approvalToken?: string
    /**
     * Give up on the request (connection, response and body) after this many
     * milliseconds with a TransientApiError. Default: apiRequestTimeouts.defaultMs.
     * Without a bound a stalled connection waits for the platform's own
     * timeout (5 minutes for response headers), which is how a finished deploy
     * got printed minutes late.
     */
    timeoutMs?: number
}

/**
 * How long one API call may take before it is abandoned. `statusMs` is for
 * reads whose answer is wanted promptly (a deploy status poll, the
 * best-effort reads after it); `defaultMs` covers everything else, which
 * includes mutations that merge a pull request. Mutable for tests.
 */
export const apiRequestTimeouts = { defaultMs: 120_000, statusMs: 5_000 }

/**
 * Fields the CLI asks for that older servers do not have yet; read as
 * absent (undefined) when the server refuses them. Only add a field here
 * when every caller copes with it missing.
 */
const OPTIONAL_NEWER_FIELDS = new Set([
    "starterContractVersion",
    "starterPreviousContractVersion",
    "starterRef",
    "starterMoves",
    "starterTemplateRef",
    "starterPreviousTemplateRef",
    "fromTemplateRef",
    "toTemplateRef",
    "alreadyPublished",
    "billedThrough",
    "billingProvider",
    "deployMinutes",
    "agentChargeCeilingUsd",
    "agentChargeCeilingIsDefault",
    "agentChargesLast30DaysUsd",
    "cancelsAt",
    "cancellationNotice",
    "monthlyTotalGoingForward",
    "savedCards",
    "alwaysOnPrice",
    "pipeline",
    "holdReason",
    "alwaysOn",
    "projectContractVersion",
    "currentContractVersion",
    "contractWarning",
    "includedRoomExemptUntil",
    "requestedByUserId",
    "deployId",
    "deployRefusal",
    "deployTarget",
])

/**
 * Minimal GraphQL-over-fetch client. Authenticates with the stored rbk_ API
 * key and targets the configured organization via X-Repobot-Account.
 */
export async function graphqlRequest<T>(
    query: string,
    variables?: Record<string, unknown>,
    options: GraphqlRequestOptions = {},
): Promise<T> {
    const config = options.unauthenticated ? undefined : resolveConfig()
    const apiUrl = config?.apiUrl ?? resolveApiUrl()
    const headers: Record<string, string> = {
        "content-type": "application/json",
        // Explicit surface self-identification plus a versioned user agent:
        // the server's platform attribution prefers the header, and the UA
        // keeps the older "repobot" substring heuristic working as fallback.
        "x-repobot-client": "cli",
        "user-agent": `spaceboy-cli/${CLI_VERSION}`,
        ...(config !== undefined ? { authorization: `Bearer ${config.token}` } : {}),
        // This CLI shows a person an approval link and waits for it
        // (personApproval.ts); the token rides on the repeated request.
        "x-spaceboy-person-approval": "link",
        ...(options.approvalToken !== undefined ? { "x-spaceboy-approval-token": options.approvalToken } : {}),
    }
    const accountId = options.accountId ?? config?.accountId
    if (accountId && config !== undefined) {
        headers["x-repobot-account"] = accountId
    }

    const timeoutMs = options.timeoutMs ?? apiRequestTimeouts.defaultMs
    let response: Response
    try {
        response = await fetch(apiUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(timeoutMs),
        })
    } catch (error) {
        throw unreachableError(apiUrl, error, timeoutMs)
    }

    await warnIfBelowServerMinimum(response)

    if (response.status === 401 || response.status === 403) {
        throw new CliError(
            "Authentication failed. Your API key may be revoked or invalid; run `spaceboy login` with a fresh key.",
            EXIT_AUTH,
        )
    }

    let body: GraphqlResponse<T>
    try {
        body = (await response.json()) as GraphqlResponse<T>
    } catch (error) {
        if (isTimeoutError(error)) {
            throw unreachableError(apiUrl, error, timeoutMs)
        }
        const message = `Unexpected non-JSON response from the API (HTTP ${response.status}).`
        throw isTransientHttpStatus(response.status)
            ? new TransientApiError(message, response.status)
            : new CliError(message)
    }

    // An older server does not know a field this CLI added later: GraphQL
    // validation refuses the whole operation before running it, so it is
    // sent again without those fields (the CLI treats them as absent).
    const unknownFields = (body.errors ?? []).map((error) => /^Cannot query field "(\w+)" on type/.exec(error.message)?.[1])
    if (
        unknownFields.length > 0
        && unknownFields.every((field): field is string => field !== undefined && OPTIONAL_NEWER_FIELDS.has(field))
        && !options.withoutNewerFields
    ) {
        // The field, and its selection set when it has one ({ ... }, with at most one nested level).
        const stripped = unknownFields.reduce(
            (text, field) => text.replace(new RegExp(`\\s+${field}\\b(\\s*\\{(?:[^{}]|\\{[^{}]*\\})*\\})?`, "g"), ""),
            query,
        )
        return graphqlRequest<T>(stripped, variables, { ...options, withoutNewerFields: true })
    }

    const firstError = body.errors?.[0]
    // A gateway or server failure that still came back as JSON (5xx with no
    // data): the request was not judged, so it is retryable like the rest.
    if (isTransientHttpStatus(response.status) && body.data == null) {
        throw new TransientApiError(
            `The API failed to answer (HTTP ${response.status})${firstError ? `: ${firstError.message}` : "."}`,
            response.status,
        )
    }
    if (firstError) {
        const input = (variables?.["input"] ?? undefined) as { projectId?: unknown } | undefined
        const projectId = typeof input?.projectId === "string" ? input.projectId : undefined
        const error = await cliErrorForGraphqlError(firstError, accountId, projectId)
        const approval = personApprovalRefusalOf(error)
        if (approval !== undefined && options.approvalToken === undefined) {
            // One link, one wait, then the same request again with the
            // approval: the person approves exactly this request.
            await waitForPersonApproval(approval, {
                poll: async (approvalToken) =>
                    (await graphqlRequest<PollCliLoginData>(pollCliLoginMutation, { input: { deviceCode: approvalToken } }, { unauthenticated: true }))
                        .pollCliLogin.status,
                sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                now: () => Date.now(),
                machineReadable: process.argv.includes("--json") || process.stderr.isTTY !== true,
            })
            return graphqlRequest<T>(query, variables, { ...options, approvalToken: approval.approvalToken })
        }
        throw error
    }
    if (body.data === undefined) {
        throw new CliError(`The API returned no data (HTTP ${response.status}).`)
    }
    return body.data
}

/**
 * An older server's validation refusal of an input field it does not know:
 * the operation did not run, so it can be sent again without the field.
 * Matches the server's formatted reason (`Field "x" is not defined by type
 * "Y".`, GraphqlServer withoutQuotedValues), pinned by the backend test
 * "an unknown input field is refused by the real error formatter".
 */
export function isUnknownInputFieldError(error: unknown, field: string): boolean {
    return error instanceof CliError && !(error instanceof TransientApiError) && error.message.includes(`Field "${field}" is not defined by type`)
}

function isTimeoutError(error: unknown): boolean {
    return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
}

function unreachableError(apiUrl: string, error: unknown, timeoutMs: number): TransientApiError {
    if (isTimeoutError(error)) {
        const failure = new TransientApiError(
            `The Spaceboy API at ${apiUrl} did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s.`,
        )
        failure.timedOut = true
        return failure
    }
    return new TransientApiError(
        `Could not reach the Spaceboy API at ${apiUrl}: ${error instanceof Error ? error.message : String(error)}`,
    )
}

let warnedBelowServerMinimum = false

/** One CLI invocation is one process; only the test harness spans many. */
export function resetVersionWarningForTests(): void {
    warnedBelowServerMinimum = false
}

/** npm's "latest" manifest for the package; only `version` is read. */
const npmLatestUrl = "https://registry.npmjs.org/@spaceboy-ai/cli/latest"
const npmLookupTimeoutMs = 3_000

/**
 * The server advertises the minimum CLI version it expects on every
 * response, so a stale install learns it is stale on its first call —
 * instead of failing later with "unknown command" when it hits a feature
 * it never shipped with. Advisory only, once per invocation, on stderr.
 *
 * The advice must be followable: it names an exact version, and only one
 * npm actually serves. The registry is asked only on this (rare) stale
 * path, with a short timeout; when npm has nothing newer — the platform
 * raised its minimum before the release reached npm, as happened with
 * 0.4.0 — the warning says so instead of sending the reader to an install
 * that changes nothing.
 */
async function warnIfBelowServerMinimum(response: Response): Promise<void> {
    if (warnedBelowServerMinimum) {
        return
    }
    const minimum = response.headers.get("x-repobot-min-cli-version")
    if (!minimum || compareVersions(CLI_VERSION, minimum) >= 0) {
        return
    }
    warnedBelowServerMinimum = true
    printDiagnostic(upgradeAdvice(minimum, await fetchNpmLatestVersion()))
}

/** The stale-CLI warning text; exported for tests. */
export function upgradeAdvice(minimum: string, npmLatest: string | undefined): string {
    const stale = `This CLI is ${CLI_VERSION}; the API expects at least ${minimum}, so some commands may be missing or behave differently.`
    if (npmLatest !== undefined && compareVersions(npmLatest, CLI_VERSION) > 0) {
        const stillShort =
            compareVersions(npmLatest, minimum) < 0
                ? ` (npm's newest, still below ${minimum}; it is the best available)`
                : ""
        return (
            `${stale} Upgrade to ${npmLatest}${stillShort}: npm install -g @spaceboy-ai/cli@${npmLatest}` +
            ` — or without installing: npx -y @spaceboy-ai/cli@${npmLatest} <command>`
        )
    }
    if (npmLatest !== undefined) {
        return (
            `${stale} No newer version is published on npm yet (newest: ${npmLatest}), so there is nothing to install;` +
            " the commands this version has keep working."
        )
    }
    return (
        `${stale} Could not check npm for a newer version; see` +
        " https://www.npmjs.com/package/@spaceboy-ai/cli and install a version >= " +
        `${minimum} only if one is listed.`
    )
}

async function fetchNpmLatestVersion(): Promise<string | undefined> {
    try {
        const response = await fetch(npmLatestUrl, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(npmLookupTimeoutMs),
        })
        if (!response.ok) {
            return undefined
        }
        const body = (await response.json()) as { version?: unknown }
        return typeof body.version === "string" && /^\d+\.\d+\.\d+/.test(body.version)
            ? body.version
            : undefined
    } catch {
        return undefined
    }
}

function exitCodeForGraphqlError(error: GraphqlErrorShape): number {
    const code = error.extensions?.code
    if (error.extensions?.customerCodePaused !== undefined) {
        return EXIT_PAUSED
    }
    if (code === "UNAUTHENTICATED") {
        return EXIT_AUTH
    }
    if (code === "PERMISSION_DENIED" || code === "FAILED_PRECONDITION") {
        return EXIT_FORBIDDEN
    }
    // Paywall refusals exit 4 even without a gRPC-style code.
    if (error.extensions?.publishRequired !== undefined || offeringForPaywallMessage(error.message) !== undefined) {
        return EXIT_FORBIDDEN
    }
    return EXIT_FAILURE
}

/**
 * Legacy-only fallback: maps the wording older backends (pre per-project
 * billing) put in a paywall refusal to the offering that clears it, for
 * servers that do not yet send the structured `publishRequired.offering`.
 * Current servers send the structured field and current publishing is
 * per-project (`spaceboy billing publish`); this matcher only catches the
 * old Site/Premium/Enterprise wording still served by old deployments.
 */
function offeringForPaywallMessage(message: string): "site" | "app" | "business" | undefined {
    if (/(Enterprise|Business) unlock/i.test(message)) {
        return "business"
    }
    if (/publishes as (an|a Premium) app|published app|template is Premium/i.test(message)) {
        return "app"
    }
    if (/Publishing this site/i.test(message)) {
        return "site"
    }
    return undefined
}

/** The server's stable out-of-credits prefix (mirrored in web UsageErrors). */
const outOfCreditsPrefix = "Out of usage credits"

/** Guards the enrichment's own API calls from re-entering the enrichment. */
let enrichmentInFlight = false

/**
 * Every API error gets the same treatment the setup credit gate pioneered:
 * a credit wall carries the balance and a minted checkout link, a paywall
 * points at `billing publish`. Enrichment is best-effort — its own API
 * calls failing must never mask the original error.
 */
async function cliErrorForGraphqlError(
    error: GraphqlErrorShape,
    accountId: string | undefined,
    projectId?: string,
): Promise<CliError> {
    const exitCode = exitCodeForGraphqlError(error)
    const code = error.extensions?.code
    // A structured usage-billing refusal (build credits, concurrency, ...)
    // keeps its own code, exit code and details: the generic out-of-credits
    // enrichment below would replace them with a RESOURCE_EXHAUSTED exit 1.
    const usageBilling = error.extensions?.usageBilling
    if (usageBilling !== undefined) {
        return usageBillingError(error.message, usageBilling)
    }
    if (!enrichmentInFlight && isOutOfCredits(error)) {
        enrichmentInFlight = true
        try {
            return await outOfCreditsError(error, accountId)
        } catch {
            // Fall through to the unenriched error.
        } finally {
            enrichmentInFlight = false
        }
    }
    const customerCodePaused = error.extensions?.customerCodePaused
    if (customerCodePaused !== undefined) {
        // apiCode is the stable refusal code (not the gRPC status) so
        // agents can branch on it; the detail rides as --json details.
        return new CliError(error.message, EXIT_PAUSED, customerCodePaused.code, undefined, customerCodePaused)
    }
    const deployInProgress = error.extensions?.deployInProgress
    if (deployInProgress !== undefined) {
        return new CliError(error.message, EXIT_FORBIDDEN, "DEPLOY_IN_PROGRESS", { kind: "run_command", value: deployInProgress.next }, deployInProgress)
    }
    const personApproval = error.extensions?.personApproval
    if (personApproval !== undefined) {
        // graphqlRequest waits for the person and repeats the request; this
        // error only surfaces where it does not (or the wait is not wanted).
        return new CliError(error.message, EXIT_FORBIDDEN, personApproval.code, { kind: "open_url", value: personApproval.approvalUrl }, { personApproval })
    }
    const ciRed = error.extensions?.ciRed
    if (ciRed !== undefined) {
        // Exit 1 (the code is broken, not a permission or plan problem); the
        // structured refusal rides as details, the next command as action.
        return new CliError(
            describeCiRedRefusal(ciRed, error.message),
            EXIT_FAILURE,
            code,
            { kind: "run_command", value: ciRed.next },
            ciRed,
        )
    }
    // The structured detail when the server sends it; the wording only as a
    // fallback for servers that predate it.
    const structured = error.extensions?.publishRequired?.offering
    const offering = structured ? (structured === "SITE" ? "site" : "app") : offeringForPaywallMessage(error.message)
    if (!enrichmentInFlight && exitCode === EXIT_FORBIDDEN && offering !== undefined) {
        // Publishing is per project: name the project the refused request was
        // about, so the command works as printed. `billing publish` serves
        // both billing models (the server picks the organization's) and only
        // ever returns a checkout link or asks for --confirm-charge.
        const command =
            offering === "business"
                ? "spaceboy billing buy business"
                : projectId !== undefined
                  ? `spaceboy billing publish --project ${projectId} --wait`
                  : "spaceboy billing publish --wait"
        return new CliError(
            `${error.message} Mint a checkout link with \`${command}\`.`,
            exitCode,
            code,
            { kind: "run_command", value: command },
        )
    }
    const connectionRefusal = error.extensions?.connectionRefusal
    if (connectionRefusal !== undefined) {
        // Exit 4 with the refusal's own code; a person's page as the action
        // when there is one, otherwise the command to run again.
        const action = connectionRefusal.url
            ? { kind: "open_url" as const, value: connectionRefusal.url }
            : connectionRefusal.nextCommand
              ? { kind: "run_command" as const, value: connectionRefusal.nextCommand }
              : undefined
        return new CliError(
            `${error.message}${connectionRefusal.url ? `\n\n  ${connectionRefusal.url}` : ""}`,
            EXIT_FORBIDDEN,
            connectionRefusal.code,
            action,
            { connectionRefusal },
        )
    }
    const appleKeyRejection = error.extensions?.appleKeyRejection
    if (appleKeyRejection !== undefined) {
        return new CliError(error.message, exitCode, code, undefined, { appleKeyRejection })
    }
    return new CliError(error.message, exitCode, code)
}

/**
 * A credit wall: the stable message prefix, or the usage details the server
 * attaches to one. RESOURCE_EXHAUSTED alone is not enough: rate limits (a
 * busy GitHub write budget, sign-in throttles, build capacity) share that
 * status and must not be shown as a top-up prompt.
 */
function isOutOfCredits(error: GraphqlErrorShape): boolean {
    return (
        error.message.startsWith(outOfCreditsPrefix) ||
        (error.extensions?.code === "RESOURCE_EXHAUSTED" && error.extensions?.usage !== undefined)
    )
}

async function outOfCreditsError(
    error: GraphqlErrorShape,
    accountId: string | undefined,
): Promise<CliError> {
    // Newer servers attach the balance and top-up bounds to the error itself
    // (extensions.usage); older ones need the follow-up summary query.
    let usage = error.extensions?.usage
    let resolvedAccountId = accountId
    if (usage === undefined) {
        resolvedAccountId ??= (
            await graphqlRequest<CurrentUserData>(currentUserQuery)
        ).currentUser.currentAccount?.id
        if (resolvedAccountId === undefined) {
            return new CliError(error.message, EXIT_FAILURE, error.extensions?.code)
        }
        usage = (
            await graphqlRequest<UsageSummaryData>(usageSummaryQuery, {
                input: { accountId: resolvedAccountId },
            })
        ).usageSummary
    }
    const balanceUsd = usage.creditBalanceUsd + usage.planCreditBalanceUsd
    // Size the top-up to the shortfall against the run estimate (structured
    // when the server sent it, else parsed from "estimated ~$4.20"), the
    // minimum otherwise.
    const estimateUsd =
        usage.estimatedCostUsd ??
        (() => {
            const match = /estimated ~\$(\d+(?:\.\d+)?)/.exec(error.message)
            return match === null ? undefined : Number.parseFloat(match[1]!)
        })()
    const shortfall =
        estimateUsd === undefined ? usage.minimumTopUpUsd : Math.ceil(estimateUsd - balanceUsd)
    const amountUsd = Math.min(
        usage.maximumTopUpUsd,
        Math.max(usage.minimumTopUpUsd, shortfall),
    )
    // A saved card means no human round-trip is needed: the wall becomes a
    // command (`topup --charge`) the agent can execute itself.
    if (usage.hasSavedPaymentMethod) {
        const command = `spaceboy topup ${amountUsd} --charge`
        return new CliError(
            `${error.message} The organization has $${balanceUsd.toFixed(2)} available and a ` +
                `saved card. Add $${amountUsd} of credits instantly with \`${command}\`, then ` +
                `re-run this command.`,
            EXIT_FAILURE,
            error.extensions?.code,
            { kind: "run_command", value: command },
        )
    }
    resolvedAccountId ??= (
        await graphqlRequest<CurrentUserData>(currentUserQuery)
    ).currentUser.currentAccount?.id
    if (resolvedAccountId === undefined) {
        return new CliError(error.message, EXIT_FAILURE, error.extensions?.code)
    }
    const mint = await graphqlRequest<CreateUsageTopUpCheckoutSessionData>(
        createUsageTopUpCheckoutSessionMutation,
        { input: { accountId: resolvedAccountId, amountUsd } },
    )
    const url = mint.createUsageTopUpCheckoutSession.url
    return new CliError(
        `${error.message} The organization has $${balanceUsd.toFixed(2)} available. ` +
            `Add $${amountUsd} of credits by completing checkout, then re-run this command ` +
            `(or run \`spaceboy topup ${amountUsd} --wait\` to watch for the credit):\n\n  ${url}`,
        EXIT_FAILURE,
        error.extensions?.code,
        { kind: "open_url", value: url },
    )
}
