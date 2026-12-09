import { hostname } from "node:os"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { DEFAULT_API_URL, apiEnvironment, environmentNotice, readConfig, resolveApiUrl, writeConfig } from "../config.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    CreateCliLoginData,
    CurrentUserData,
    PollCliLoginData,
    createCliLoginMutation,
    currentUserQuery,
    pollCliLoginMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printJsonLine, printLine, printSuccess } from "../output.js"
import { newIdempotencyKey } from "../resolve.js"
import { BillingCoverage, BillingCoverageData, billingCoverageQuery } from "../operations.js"
import { earlierPlanSummary } from "./billing.js"

export function registerAuthCommands(program: Command): void {
    program
        .command("login")
        .description(
            "Log in by approving a code in the browser (works before you have an account), or store an API key with --token",
        )
        .option("--token <token>", "Spaceboy API key (rbk_...); skips the browser approval")
        .option("--api-url <url>", "GraphQL endpoint override")
        .action(async (options: { token?: string; apiUrl?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            if (options.apiUrl !== undefined) {
                const previous = readConfig()
                writeConfig({ ...previous, apiUrl: options.apiUrl })
            }
            if (options.token !== undefined) {
                await loginWithToken(options.token)
                return
            }
            await loginWithDeviceFlow(json)
        })

    program
        .command("logout")
        .description("Remove the stored API key")
        .action(() => {
            const previous = readConfig()
            writeConfig({ ...previous, token: undefined })
            printSuccess("Logged out.")
        })

    program
        .command("whoami")
        .description("Show the authenticated user and active organization")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<CurrentUserData>(currentUserQuery)
            const user = data.currentUser
            // Which backend this login belongs to, said only when it is not
            // production (a development login looks the same otherwise).
            const notice = environmentNotice()
            if (json) {
                printJson({
                    id: user.id,
                    email: user.email,
                    username: user.username,
                    account: user.currentAccount,
                    ...(notice !== undefined
                        ? { environment: apiEnvironment().name, apiUrl: resolveApiUrl() }
                        : {}),
                })
                return
            }
            if (notice !== undefined) {
                printLine(notice)
            }
            printLine(`User: ${user.email} (${user.id})`)
            if (user.currentAccount) {
                printLine(`Organization: ${user.currentAccount.name} (${user.currentAccount.id}) — ${await billingModelPhrase(user.currentAccount)}`)
            } else {
                printLine("Organization: none")
            }
        })
}

async function loginWithToken(token: string): Promise<void> {
    if (!token.startsWith("rbk_")) {
        throw new CliError("API keys start with rbk_.", EXIT_USAGE)
    }
    const previous = readConfig()
    writeConfig({
        ...previous,
        token,
        apiUrl: previous.apiUrl ?? DEFAULT_API_URL,
    })
    // Verify immediately so a bad key fails at login, not first use.
    const data = await graphqlRequest<CurrentUserData>(currentUserQuery)
    const account = data.currentUser.currentAccount
    printSuccess(
        `Logged in as ${data.currentUser.email}${account ? ` (org: ${account.name})` : ""}.`,
    )
}

/**
 * The device-authorization flow: works with zero credentials, so a brand-new
 * user can start from the terminal. The human approves (signing up on the
 * way if needed) in a browser; the poll receives a freshly minted API key
 * exactly once. With --json this streams NDJSON: a "verification" event the
 * agent relays to its human, then a terminal "logged_in" event.
 */
async function loginWithDeviceFlow(json: boolean): Promise<void> {
    const login = await beginDeviceLogin()
    printVerification(login, json)
    await awaitDeviceLogin(login, json)
}

export type DeviceLogin = CreateCliLoginData["createCliLogin"]

/** Mint a browser-approval login (no credentials needed). */
export async function beginDeviceLogin(): Promise<DeviceLogin> {
    const created = await graphqlRequest<CreateCliLoginData>(
        createCliLoginMutation,
        { input: { label: `CLI on ${hostname()}`, idempotencyKey: newIdempotencyKey() } },
        { unauthenticated: true },
    )
    return created.createCliLogin
}

/** The approval link and code, as `login` prints them (an NDJSON event with --json). */
export function printVerification(login: DeviceLogin, json: boolean): void {
    if (json) {
        printJsonLine({
            event: "verification",
            verificationUrl: login.verificationUrl,
            userCode: login.userCode,
            expiresAt: login.expiresAt,
        })
    } else {
        printLine("Open this link in a browser and approve the login")
        printLine("(no Spaceboy account yet? you can sign up right there):")
        printLine("")
        printLine(`  ${login.verificationUrl}`)
        printLine("")
        printLine(`Confirmation code: ${login.userCode}`)
        printLine("")
        printDiagnostic("Waiting for approval (Ctrl-C to cancel)…")
    }
}

/**
 * Poll a device login until it is approved (stores the key), denied or
 * expired. With `quiet`, success prints nothing (the caller reports).
 */
export async function awaitDeviceLogin(
    login: Pick<DeviceLogin, "deviceCode" | "expiresAt" | "pollIntervalSeconds">,
    json: boolean,
    quiet = false,
): Promise<void> {
    const deadline = Date.parse(login.expiresAt)
    while (Date.now() < deadline) {
        await sleep(Math.max(1, login.pollIntervalSeconds) * 1_000)
        let poll: PollCliLoginData["pollCliLogin"]
        try {
            poll = (
                await graphqlRequest<PollCliLoginData>(
                    pollCliLoginMutation,
                    { input: { deviceCode: login.deviceCode } },
                    { unauthenticated: true },
                )
            ).pollCliLogin
        } catch (error) {
            if (error instanceof CliError && error.exitCode !== EXIT_FAILURE) {
                throw error
            }
            // Transient poll failures never abort the wait.
            continue
        }
        if (poll.status === "PENDING" || poll.status === "APPROVED") {
            continue
        }
        if (poll.status === "CLAIMED" && poll.token !== null) {
            const previous = readConfig()
            writeConfig({
                ...previous,
                token: poll.token,
                apiUrl: previous.apiUrl ?? DEFAULT_API_URL,
                ...(poll.accountId !== null ? { accountId: poll.accountId } : {}),
                pendingLogin: undefined,
            })
            if (quiet) {
                printDiagnostic(`Logged in as ${poll.email ?? "your user"}.`)
            } else if (json) {
                printJsonLine({
                    event: "logged_in",
                    email: poll.email,
                    accountId: poll.accountId,
                    accountName: poll.accountName,
                })
            } else {
                printSuccess(
                    `Logged in as ${poll.email ?? "your user"}${
                        poll.accountName ? ` (org: ${poll.accountName})` : ""
                    }.`,
                )
            }
            return
        }
        if (poll.status === "CLAIMED") {
            throw new CliError(
                "This login was already completed by another terminal. Run `spaceboy login` again.",
            )
        }
        if (poll.status === "DENIED") {
            throw new CliError("The login request was denied in the browser.")
        }
        throw new CliError("The login request expired. Run `spaceboy login` again.")
    }
    throw new CliError("The login request expired before it was approved. Run `spaceboy login` again.")
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * How the organization pays, in words that never contradict `billing show`
 * (never "plan FREE" for an organization that pays per project or holds
 * complimentary slots).
 */
async function billingModelPhrase(account: { id: string; planCode: string; billingStatus: string; paidSiteQuantity: number; paidAppQuantity: number }): Promise<string> {
    try {
        const data = await graphqlRequest<{ usageBilling: { model: string; projects?: unknown[]; monthlyTotal?: { amount: number } } }>(
            "query CliWhoamiBilling($input: UsageBillingInput!) { usageBilling(input: $input) { model } }",
            { input: { accountId: account.id } },
        )
        if (data.usageBilling.model === "USAGE") {
            return "pays per published project (`spaceboy billing show`)"
        }
    } catch {
        // An older server: fall through to the earlier plans' words.
    }
    // The earlier plans: what really pays (project subscriptions, pooled
    // slots, complimentary grants), never "0 paid slots" for an
    // organization paying per project subscription (walk 2026-11-30).
    let coverage: BillingCoverage | undefined
    try {
        coverage = (await graphqlRequest<BillingCoverageData>(billingCoverageQuery, { input: { accountId: account.id } })).billingCoverage
    } catch {
        coverage = undefined
    }
    return `${earlierPlanSummary(account, coverage)} (\`spaceboy billing show\` lists what covers each project)`
}
