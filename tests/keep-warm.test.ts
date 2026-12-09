import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"

let configDir: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({
        status: 200,
        headers: new Headers(),
        json: async () => ({ data, errors }),
    })
}

function requestBody(callIndex: number): { query: string; variables: { input: Record<string, unknown> } } {
    return JSON.parse(fetchMock.mock.calls[callIndex]![1].body as string)
}

const account = {
    id: "acct_1",
    name: "Acme",
    slug: "acme",
    planCode: "FREE",
    billingStatus: "ACTIVE",
    projectCount: 1,
    maxProjects: 3,
    canUseApi: true,
    paidSiteQuantity: 0,
    paidAppQuantity: 1,
}
const currentUser = {
    currentUser: { id: "usr_1", email: "a@example.com", username: "a", accounts: [account], currentAccount: account },
}

function keepWarm(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        environmentId: "env_prod",
        projectId: "prj_1",
        mode: "PRODUCTION",
        functions: [],
        billing: "BILLED",
        maxFunctions: 2,
        monthlyPriceUsd: 20,
        monthlyTotalUsd: 0,
        chargedMonthlyUsd: 0,
        note: "Every function scales to zero when idle.",
        receipt: null,
        nextCommand: null,
        ...overrides,
    }
}

function refusal(code: string, extra: Record<string, unknown> = {}): Array<{ message: string; extensions: object }> {
    return [
        {
            message: `refused: ${code}`,
            extensions: { code: "FAILED_PRECONDITION", usageBilling: { code, projectId: "prj_1", ...extra } },
        },
    ]
}

const turnedOn = keepWarm({
    functions: ["graphql__request__api"],
    monthlyTotalUsd: 20,
    chargedMonthlyUsd: 20,
    note: "Kept warm (always-on, minimum 1 instance): graphql__request__api. $20 a month per function (1 vCPU), on the organization's subscription. Applied to the production functions now; no deploy is needed.",
    receipt: "Paid: always-on for graphql__request__api of Shop (prj_1) in Acme (acct_1), $20 a month more (prorated for the rest of this billing period), renews with the subscription.",
    nextCommand: null,
})

describe("environments keep-warm (always-on)", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-test-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["SPACEBOY_API_KEY"] = ["rbk", "test", "token"].join("_")
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        process.env["SPACEBOY_PAYMENT_POLL_MS"] = "1"
        process.env["SPACEBOY_PAYMENT_HEARTBEAT_MS"] = "1"
        stdoutLines = []
        stderrLines = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdoutLines.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            stderrLines.push(String(chunk))
            return true
        })
        vi.stubGlobal("fetch", fetchMock)
        fetchMock.mockReset()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(configDir, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
        delete process.env["SPACEBOY_PAYMENT_POLL_MS"]
        delete process.env["SPACEBOY_PAYMENT_HEARTBEAT_MS"]
    })

    it("shows the setting and the price without changing it", async () => {
        mockGraphql(currentUser)
        mockGraphql({ environmentKeepWarm: keepWarm() })

        const exitCode = await run(["--json", "environments", "keep-warm", "env_prod"])

        expect(exitCode).toBe(0)
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(requestBody(1).query).toContain("environmentKeepWarm(")
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_prod" })
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ functions: [], mode: "PRODUCTION", billing: "BILLED", monthlyPriceUsd: 20 })
    })

    it("without --confirm-charge: exit 4, the amount and the full command, nothing charged", async () => {
        mockGraphql(currentUser)
        mockGraphql(
            null,
            refusal("CHARGE_CONFIRMATION_REQUIRED", {
                amountUsd: 20,
                interval: "month",
                nextCommand: "spaceboy environments keep-warm production --project prj_1 --functions graphql__request__api --confirm-charge 20",
            }),
        )

        const exitCode = await run(["--json", "environments", "keep-warm", "env_prod", "--functions", "graphql__request__api"])

        expect(exitCode).toBe(4)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_prod", functions: ["graphql__request__api"] })
        const error = JSON.parse(stdoutLines.join("") || stderrLines.join(""))
        const body = JSON.stringify(error)
        expect(body).toContain("CHARGE_CONFIRMATION_REQUIRED")
        expect(body).toContain('"amountUsd":20')
        expect(body).toContain("--confirm-charge 20")
    })

    it("turns it on with the confirmed amount, prints the receipt and says it is applied now (no deploy)", async () => {
        mockGraphql(currentUser)
        mockGraphql({ userDidSetEnvironmentKeepWarm: turnedOn })

        const exitCode = await run(["environments", "keep-warm", "env_prod", "--functions", "graphql__request__api", "--confirm-charge", "20"])

        expect(exitCode).toBe(0)
        expect(requestBody(1).query).toContain("userDidSetEnvironmentKeepWarm(")
        expect(requestBody(1).variables.input).toEqual({
            accountId: "acct_1",
            environmentId: "env_prod",
            functions: ["graphql__request__api"],
            confirmChargeUsd: 20,
        })
        const output = stdoutLines.join("") + stderrLines.join("")
        expect(output).toContain("Paid: always-on for graphql__request__api")
        expect(output).toContain("$20 a month")
        expect(output).toContain("no deploy is needed")
        expect(output).not.toContain("spaceboy deploy --project prj_1 --target production")
    })

    it("no card on file: prints the one card link, waits, and continues by itself (NDJSON)", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, refusal("PAYMENT_METHOD_REQUIRED", { amountUsd: 20, nextCommand: "spaceboy billing manage", billingPageUrl: "https://console.test/billing" }))
        mockGraphql({ createBillingPortalSession: { url: "https://billing.stripe.com/p/session/test_portal" } })
        mockGraphql(null, refusal("PAYMENT_METHOD_REQUIRED", { amountUsd: 20 }))
        mockGraphql({ userDidSetEnvironmentKeepWarm: turnedOn })

        const exitCode = await run(["--json", "environments", "keep-warm", "env_prod", "--functions", "graphql__request__api", "--confirm-charge", "20"])

        expect(exitCode).toBe(0)
        const events = stdoutLines.join("").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
        expect(events[0]).toMatchObject({ event: "payment_method_required", amountUsd: 20, url: "https://billing.stripe.com/p/session/test_portal" })
        expect(events.at(-1)).toMatchObject({ event: "paid", chargedMonthlyUsd: 20, functions: ["graphql__request__api"] })
        // The same confirmed change was retried; nothing else was asked of the agent.
        expect(requestBody(4).variables.input).toMatchObject({ confirmChargeUsd: 20, functions: ["graphql__request__api"] })
    })

    it("no card and --no-wait: exit 4 with the refusal", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, refusal("PAYMENT_METHOD_REQUIRED", { amountUsd: 20, nextCommand: "spaceboy billing manage" }))

        const exitCode = await run(["environments", "keep-warm", "env_prod", "--functions", "graphql__request__api", "--confirm-charge", "20", "--no-wait"])

        expect(exitCode).toBe(4)
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("more than the limit: exit 4 ALWAYS_ON_LIMIT", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, refusal("ALWAYS_ON_LIMIT", { limit: 2, nextCommand: "spaceboy environments keep-warm production --project prj_1 --functions a,b" }))

        const exitCode = await run(["--json", "environments", "keep-warm", "env_prod", "--functions", "a,b,c", "--confirm-charge", "60"])

        expect(exitCode).toBe(4)
        expect(stdoutLines.join("") + stderrLines.join("")).toContain("ALWAYS_ON_LIMIT")
    })

    it("--off sends an empty list", async () => {
        mockGraphql(currentUser)
        mockGraphql({ userDidSetEnvironmentKeepWarm: keepWarm() })

        const exitCode = await run(["environments", "keep-warm", "env_prod", "--off"])

        expect(exitCode).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_prod", functions: [] })
    })

    it("refuses --off together with --functions before calling the API", async () => {
        const exitCode = await run(["environments", "keep-warm", "env_prod", "--off", "--functions", "x"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("surfaces the server's refusal on a development environment", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, [
            {
                message:
                    "Keep-warm is for production environments only: development environments always scale to zero. Use it on production: spaceboy environments keep-warm production.",
                extensions: { code: "FAILED_PRECONDITION" },
            },
        ])

        const exitCode = await run(["environments", "keep-warm", "env_dev", "--functions", "graphql__request__api", "--confirm-charge", "20"])

        expect(exitCode).not.toBe(0)
        expect(stderrLines.join("") + stdoutLines.join("")).toContain("production environments only")
    })
})
