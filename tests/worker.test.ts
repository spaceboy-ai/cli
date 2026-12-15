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

function worker(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        environmentId: "env_prod",
        projectId: "prj_1",
        mode: "PRODUCTION",
        enabled: false,
        declared: true,
        deployed: true,
        running: false,
        billing: "BILLED",
        monthlyPriceUsd: 60,
        chargedMonthlyUsd: 0,
        note: "Background worker off: no loop runs.",
        receipt: null,
        nextCommand: "spaceboy environments worker production --project prj_1 --on",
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

const turnedOn = worker({
    enabled: true,
    running: true,
    chargedMonthlyUsd: 60,
    note: "Background worker on: running (one instance, 1 vCPU, 512 MiB, CPU always on). Applied now; no deploy is needed.",
    receipt: "Paid: background worker for Shop (prj_1) in Acme (acct_1), $60 a month more (prorated for the rest of this billing period), renews with the subscription.",
    nextCommand: null,
})

describe("environments worker (background worker add-on)", () => {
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

    it("shows whether the worker is on and running, and the price, without changing anything", async () => {
        mockGraphql(currentUser)
        mockGraphql({ environmentWorker: worker() })

        const exitCode = await run(["--json", "environments", "worker", "env_prod"])

        expect(exitCode).toBe(0)
        expect(requestBody(1).query).toContain("environmentWorker(")
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_prod" })
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ enabled: false, running: false, declared: true, monthlyPriceUsd: 60 })
    })

    it("human status names on/off, running and the declaration", async () => {
        mockGraphql(currentUser)
        mockGraphql({ environmentWorker: worker({ enabled: true, running: true }) })

        const exitCode = await run(["environments", "worker", "env_prod"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("") + stderrLines.join("")).toContain("Worker: on; running: yes; declared (WORKER): yes")
    })

    it("--on without --confirm-charge: exit 4 with the amount and the full command, nothing charged", async () => {
        mockGraphql(currentUser)
        mockGraphql(
            null,
            refusal("CHARGE_CONFIRMATION_REQUIRED", {
                amountUsd: 60,
                interval: "month",
                nextCommand: "spaceboy environments worker production --project prj_1 --on --confirm-charge 60",
            }),
        )

        const exitCode = await run(["--json", "environments", "worker", "env_prod", "--on"])

        expect(exitCode).toBe(4)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_prod", enabled: true })
        const body = stdoutLines.join("") + stderrLines.join("")
        expect(body).toContain("CHARGE_CONFIRMATION_REQUIRED")
        expect(body).toContain("--confirm-charge 60")
    })

    it("--on with the confirmed amount prints the receipt", async () => {
        mockGraphql(currentUser)
        mockGraphql({ userDidSetEnvironmentWorker: turnedOn })

        const exitCode = await run(["environments", "worker", "env_prod", "--on", "--confirm-charge", "60"])

        expect(exitCode).toBe(0)
        expect(requestBody(1).query).toContain("userDidSetEnvironmentWorker(")
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_prod", enabled: true, confirmChargeUsd: 60 })
        const output = stdoutLines.join("") + stderrLines.join("")
        expect(output).toContain("Paid: background worker")
        expect(output).toContain("$60 a month")
    })

    it("--off sends enabled false and no amount", async () => {
        mockGraphql(currentUser)
        mockGraphql({ userDidSetEnvironmentWorker: worker() })

        const exitCode = await run(["environments", "worker", "env_prod", "--off"])

        expect(exitCode).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_prod", enabled: false })
    })

    it("no card on file: prints the one card link, waits, and continues by itself (NDJSON)", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, refusal("PAYMENT_METHOD_REQUIRED", { amountUsd: 60, nextCommand: "spaceboy billing manage" }))
        mockGraphql({ createBillingPortalSession: { url: "https://billing.stripe.com/p/session/test_portal" } })
        mockGraphql({ userDidSetEnvironmentWorker: turnedOn })

        const exitCode = await run(["--json", "environments", "worker", "env_prod", "--on", "--confirm-charge", "60"])

        expect(exitCode).toBe(0)
        const events = stdoutLines.join("").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
        expect(events[0]).toMatchObject({ event: "payment_method_required", amountUsd: 60 })
        expect(events.at(-1)).toMatchObject({ event: "paid", chargedMonthlyUsd: 60, enabled: true })
        expect(requestBody(3).variables.input).toMatchObject({ confirmChargeUsd: 60, enabled: true })
    })

    it("refuses --on with --off, and --confirm-charge without --on, before any request", async () => {
        mockGraphql(currentUser)
        expect(await run(["environments", "worker", "env_prod", "--on", "--off"])).toBe(2)
        expect(await run(["environments", "worker", "env_prod", "--off", "--confirm-charge", "60"])).toBe(2)
        expect(fetchMock).toHaveBeenCalledTimes(0)
    })
})
