import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { agentFunnelTable } from "../src/commands/admin.js"
import { runCli } from "../src/program.js"
import { recordCliStart, telemetryEnabled } from "../src/telemetry.js"

const fetchMock = vi.fn()
let scratch: string
let savedCwd: string
let stdout: string[]

function sentBodies(): Array<{ query: string; variables?: { input?: Record<string, unknown> } }> {
    return fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as { body?: string }).body ?? "{}")))
}

describe("anonymous CLI telemetry", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        savedCwd = process.cwd()
        scratch = realpathSync(mkdtempSync(join(tmpdir(), "spaceboy-telemetry-test-")))
        process.chdir(scratch)
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_TELEMETRY"] // vitest.config.ts turns it off for every other suite
        delete process.env["DO_NOT_TRACK"]
        stdout = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdout.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        vi.stubGlobal("fetch", fetchMock)
        fetchMock.mockReset()
    })

    afterEach(() => {
        process.chdir(savedCwd)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        process.env["SPACEBOY_TELEMETRY"] = "0"
        delete process.env["DO_NOT_TRACK"]
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("is on by default and off under SPACEBOY_TELEMETRY=0 or DO_NOT_TRACK=1", () => {
        expect(telemetryEnabled()).toBe(true)
        for (const value of ["0", "false", "off", "no"]) {
            process.env["SPACEBOY_TELEMETRY"] = value
            expect(telemetryEnabled()).toBe(false)
        }
        delete process.env["SPACEBOY_TELEMETRY"]
        process.env["DO_NOT_TRACK"] = "1"
        expect(telemetryEnabled()).toBe(false)
        process.env["DO_NOT_TRACK"] = "0"
        expect(telemetryEnabled()).toBe(true)
    })

    it("sends no credentials, and a failure never reaches the command", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_secret"
        fetchMock.mockRejectedValueOnce(new Error("offline"))
        await expect(recordCliStart(true)).resolves.toBeUndefined()
        const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }]
        expect(init.headers["authorization"]).toBeUndefined()
        expect(JSON.parse(init.body).variables).toEqual({ input: { event: "START", hasApiKey: true } })
    })

    it("sends nothing when turned off", async () => {
        process.env["DO_NOT_TRACK"] = "1"
        await recordCliStart(false)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("`start` counts a first try (no key yet) alongside the login", async () => {
        fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
            const body = JSON.parse(init.body) as { query: string }
            const data = body.query.includes("recordCliEvent")
                ? { recordCliEvent: true }
                : {
                      createCliLogin: {
                          deviceCode: "dev_code",
                          userCode: "ABCD-EFGH",
                          verificationUrl: "https://spaceboy.test/cli/login?code=ABCD-EFGH",
                          expiresAt: new Date(Date.now() + 600_000).toISOString(),
                          pollIntervalSeconds: 0,
                      },
                  }
            return { status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) }
        })
        expect(await runCli(["node", "spaceboy", "--json", "start", "--name", "Notes"])).toBe(3)
        await new Promise((resolve) => setTimeout(resolve, 0))
        const events = sentBodies().filter((body) => body.query.includes("recordCliEvent"))
        expect(events).toHaveLength(1)
        expect(events[0]!.variables).toEqual({ input: { event: "START", hasApiKey: false } })

    })
})

describe("spaceboy admin funnel", () => {
    it("pivots daily counts into one row per day plus a total", () => {
        const today = new Date("2026-12-13T12:00:00Z")
        const rows = agentFunnelTable(
            [
                { day: "2026-12-13", metric: "DOC_FETCH", segment: "llms.txt:agent", count: 3 },
                { day: "2026-12-13", metric: "DOC_FETCH", segment: "llms-full.txt:agent", count: 1 },
                { day: "2026-12-12", metric: "DOC_FETCH", segment: "llms.txt:browser", count: 2 },
                { day: "2026-12-12", metric: "CLI_START", segment: "new", count: 5 },
                { day: "2026-12-13", metric: "CLI_PROJECT", segment: "agent_first", count: 1 },
                // Outside the window: not counted.
                { day: "2026-11-01", metric: "CLI_START", segment: "new", count: 9 },
            ],
            2,
            today,
        )
        expect(rows.map((row) => row[0])).toEqual(["2026-12-12", "2026-12-13", "total"])
        expect(rows[1]!.slice(1, 2)).toEqual(["4"]) // llms agent: llms.txt + llms-full.txt
        expect(rows[0]!.slice(3, 4)).toEqual(["2"]) // llms browser
        expect(rows[2]!.slice(8, 9)).toEqual(["5"]) // start new, total
        expect(rows[2]!.slice(10, 11)).toEqual(["1"]) // proj agent-1st, total
    })

    it("asks the API for the requested range and prints JSON", async () => {
        vi.stubGlobal("fetch", fetchMock)
        fetchMock.mockReset()
        process.env["SPACEBOY_API_KEY"] = "rbk_admin"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        const out: string[] = []
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            out.push(String(chunk))
            return true
        })
        fetchMock.mockResolvedValueOnce({
            status: 200,
            ok: true,
            headers: new Headers(),
            json: async () => ({ data: { adminAgentFunnel: { days: 14, counts: [] } } }),
        })
        expect(await runCli(["node", "spaceboy", "--json", "admin", "funnel", "--days", "14"])).toBe(0)
        const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body))
        expect(body.query).toContain("adminAgentFunnel")
        expect(body.variables).toEqual({ input: { days: 14 } })
        expect(JSON.parse(out.join(""))).toEqual({ days: 14, counts: [] })
        expect(await runCli(["node", "spaceboy", "admin", "funnel", "--days", "0"])).not.toBe(0)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        delete process.env["SPACEBOY_API_KEY"]
    })
})
