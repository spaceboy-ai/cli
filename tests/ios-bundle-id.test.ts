import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"

let configDir: string
let stdoutLines: string[]
const fetchMock = vi.fn()

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, headers: new Headers(), json: async () => ({ data }) })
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

function status(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        environmentId: "env_dev",
        projectId: "prj_1",
        mode: "DEVELOPMENT",
        bundleId: "com.spaceboy.acme-devel-x1",
        customBundleId: null,
        assignedBundleId: "com.spaceboy.acme-devel-x1",
        allowAppChanges: true,
        note: "Sign in with Apple and iPhone push use the assigned ID com.spaceboy.acme-devel-x1.",
        nextCommand: null,
        warnings: [],
        ...overrides,
    }
}

describe("environments ios-bundle-id", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-test-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["SPACEBOY_API_KEY"] = ["rbk", "test", "token"].join("_")
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        stdoutLines = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdoutLines.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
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

    it("shows the bundle ID without changing it", async () => {
        mockGraphql(currentUser)
        mockGraphql({ environmentIosBundleId: status() })

        expect(await run(["--json", "environments", "ios-bundle-id", "env_dev"])).toBe(0)
        expect(requestBody(1).query).toContain("environmentIosBundleId(")
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_dev" })
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ bundleId: "com.spaceboy.acme-devel-x1", customBundleId: null })
    })

    it("sets and clears the environment's own ID", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            userDidSetEnvironmentIosBundleId: status({
                bundleId: "com.example.fieldnotes",
                customBundleId: "com.example.fieldnotes",
                nextCommand: "spaceboy deploy --project prj_1 --target development",
            }),
        })
        expect(await run(["environments", "ios-bundle-id", "env_dev", "--set", "com.example.fieldnotes"])).toBe(0)
        expect(requestBody(1).query).toContain("userDidSetEnvironmentIosBundleId(")
        expect(requestBody(1).variables.input).toEqual({
            accountId: "acct_1",
            environmentId: "env_dev",
            bundleId: "com.example.fieldnotes",
        })
        expect(stdoutLines.join("")).toContain("com.example.fieldnotes (your own)")

        fetchMock.mockReset()
        mockGraphql(currentUser)
        mockGraphql({ userDidSetEnvironmentIosBundleId: status() })
        expect(await run(["environments", "ios-bundle-id", "env_dev", "--clear"])).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_dev", bundleId: null })
    })

    it("prints the warnings and passes --confirm-team-change for a production team change", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            userDidSetEnvironmentIosBundleId: status({
                mode: "PRODUCTION",
                bundleId: "com.example.fieldnotes",
                customBundleId: "com.example.fieldnotes",
                nextCommand: "spaceboy deploy --project prj_1 --target production",
                warnings: [
                    "If com.example.fieldnotes is not exactly the Bundle Identifier the app is signed with, Apple refuses every iPhone push (DeviceTokenNotForTopic).",
                    "Confirmed: production moves from Apple team AAAA to BBBB.",
                ],
            }),
        })
        expect(
            await run([
                "environments",
                "ios-bundle-id",
                "env_prod",
                "--set",
                "com.example.fieldnotes",
                "--confirm-team-change",
            ]),
        ).toBe(0)
        expect(requestBody(1).variables.input).toEqual({
            accountId: "acct_1",
            environmentId: "env_prod",
            bundleId: "com.example.fieldnotes",
            confirmTeamChange: true,
        })
        const out = stdoutLines.join("")
        expect(out).toContain("Warning: If com.example.fieldnotes is not exactly")
        expect(out).toContain("Warning: Confirmed: production moves from Apple team AAAA to BBBB.")
        expect(requestBody(1).query).toContain("warnings")
    })

    it("--allow-app-changes / --no-allow-app-changes change only the opt-in, keeping the ID", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            userDidSetEnvironmentIosBundleId: status({
                bundleId: "com.example.fieldnotes",
                customBundleId: "com.example.fieldnotes",
                allowAppChanges: true,
                warnings: ["Hosted builds of this environment will ... a public link"],
            }),
        })
        expect(await run(["environments", "ios-bundle-id", "env_dev", "--allow-app-changes"])).toBe(0)
        expect(requestBody(1).query).toContain("allowAppChanges")
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_dev", allowAppChanges: true })
        expect(stdoutLines.join("")).toContain("Warning: Hosted builds")

        fetchMock.mockReset()
        mockGraphql(currentUser)
        mockGraphql({ userDidSetEnvironmentIosBundleId: status({ customBundleId: "com.example.fieldnotes", allowAppChanges: false }) })
        expect(await run(["environments", "ios-bundle-id", "env_dev", "--no-allow-app-changes"])).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", environmentId: "env_dev", allowAppChanges: false })

        // With --set, the opt-in goes in the same call.
        fetchMock.mockReset()
        mockGraphql(currentUser)
        mockGraphql({ userDidSetEnvironmentIosBundleId: status({ customBundleId: "com.example.other", allowAppChanges: true }) })
        expect(await run(["environments", "ios-bundle-id", "env_dev", "--set", "com.example.other", "--allow-app-changes"])).toBe(0)
        expect(requestBody(1).variables.input).toEqual({
            accountId: "acct_1",
            environmentId: "env_dev",
            bundleId: "com.example.other",
            allowAppChanges: true,
        })
    })

    it("refuses --set with --clear before calling the API", async () => {
        expect(await run(["environments", "ios-bundle-id", "env_dev", "--set", "com.example.a", "--clear"])).not.toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()
    })
})
