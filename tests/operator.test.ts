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

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, headers: new Headers(), json: async () => ({ data }) })
}

function requestBody(callIndex: number): { query: string; variables?: { input: Record<string, unknown> } } {
    return JSON.parse(fetchMock.mock.calls[callIndex]![1].body as string)
}

const created = {
    accountId: "acct_test",
    userId: "user_test",
    email: "test-0123456789ab@operator.spaceboy.test",
    apiKeyId: "apk_1",
    apiKey: "rbk_secret",
    createdAt: "2026-12-13T00:00:00Z",
}

describe("spaceboy operator test-account", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-test-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_operator"
        process.env["SPACEBOY_API_URL"] = "https://api.dev.spaceboy.ai/graphql"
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
    })

    it("creates a test account and prints the env an agent needs as JSON", async () => {
        mockGraphql({ adminCreateTestAccount: created })
        expect(await run(["--json", "operator", "test-account", "create"])).toBe(0)
        const body = requestBody(0)
        expect(body.query).toContain("adminCreateTestAccount")
        expect(typeof body.variables!.input["idempotencyKey"]).toBe("string")
        const printed = JSON.parse(stdoutLines.join(""))
        expect(printed.env).toEqual({
            SPACEBOY_API_URL: "https://api.dev.spaceboy.ai/graphql",
            SPACEBOY_API_KEY: "rbk_secret",
            SPACEBOY_ACCOUNT: "acct_test",
        })
    })

    it("deletes a test account", async () => {
        mockGraphql({ adminDeleteTestAccount: { accountId: "acct_test", userId: "user_test", deletedProjectIds: ["prj_1"], alreadyDeleted: false } })
        expect(await run(["operator", "test-account", "delete", "acct_test"])).toBe(0)
        expect(requestBody(0).variables!.input).toEqual({ accountId: "acct_test" })
        expect(stdoutLines.join("") + stderrLines.join("")).toContain("1 project(s)")
    })

    it("refuses against production without calling the API", async () => {
        process.env["SPACEBOY_API_URL"] = "https://api.spaceboy.ai/graphql"
        expect(await run(["operator", "test-account", "create"])).not.toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain("development platform")
    })

    it("is hidden from help", async () => {
        await run(["--help"])
        expect(stdoutLines.join("")).not.toContain("operator")
    })
})
