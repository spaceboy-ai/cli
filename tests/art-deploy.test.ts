import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { renderBanner } from "../src/banner.js"
import { runCli } from "../src/program.js"
import { CLI_VERSION } from "../src/version.js"

/**
 * The art never changes what a script or agent sees: piped and --json runs
 * of `deploy --target production` and a bare `spaceboy` are byte for byte what
 * they were, whether or not the project's launch marker exists. A person at a
 * terminal gets the launch once per project.
 */
const account = { id: "acct_1", name: "Acme", slug: "acme", planCode: "FREE", billingStatus: "NONE", projectCount: 1, maxProjects: 1000, canUseApi: true, paidSiteQuantity: 0, paidAppQuantity: 0 }
const currentUser = { currentUser: { id: "usr_1", email: "agent@example.com", username: "agent", accounts: [account], currentAccount: account } }
const deployRow = {
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_1",
    environmentName: "Production",
    environmentMode: "PRODUCTION",
    status: "SUCCEEDED",
    stage: null,
    resultUrl: "https://shop.spaceboy.app",
    failureReason: null,
    createdTime: "2026-12-01T10:00:00Z",
    finishedAt: "2026-12-01T10:01:48Z",
    commitSha: "4f9c2e1aaaaaaa",
}

let configDir: string
let stdout: string[]
const saved = { isTTY: process.stdout.isTTY, columns: process.stdout.columns, rows: process.stdout.rows }
const savedEnv = { ...process.env }

const run = (args: string[]) => runCli(["node", "spaceboy", ...args])
const marker = () => join(configDir, "published", "prj_1.json")
const deploy = (...extra: string[]) => run([...extra, "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])

describe("art around deploy --target production and a bare spaceboy", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-art-"))
        process.env["REPOBOT_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["REPOBOT_API_KEY"] = "rbk_test_token"
        process.env["REPOBOT_API_URL"] = "https://api.test/graphql"
        for (const name of ["CI", "NO_COLOR", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CURSOR_AGENT", "CODEX_SANDBOX", "CODEX_CI", "GEMINI_CLI", "AI_AGENT", "AGENT", "AIDER_MODEL", "OPENCODE", "SPACEBOY_NO_MOTION", "SPACEBOY_DEMO_ART"]) {
            delete process.env[name]
        }
        stdout = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (stdout.push(String(chunk)), true))
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        const answers: Array<[string, unknown]> = [
            ["currentUser", currentUser],
            ["cicdHealth", { cicdHealth: { projectId: "prj_1", overall: "NO_DATA", generatedAt: "x", groups: [] } }],
            ["usageBilling(", { usageBilling: { model: "USAGE", publishedProjects: [] } }],
            ["userDidRequestEnvironmentDeploy", { userDidRequestEnvironmentDeploy: deployRow }],
            ["environmentInfrastructure", { environmentInfrastructure: { hostingUrl: "https://shop.spaceboy.app", graphqlUrl: null } }],
        ]
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init: { body: string }) => {
                const query = (JSON.parse(init.body) as { query: string }).query
                if (query.includes("Promotion")) {
                    return { status: 200, headers: new Headers(), json: async () => ({ errors: [{ message: "not published", extensions: { code: "FAILED_PRECONDITION" } }] }) }
                }
                const found = answers.find(([match]) => query.includes(match))
                return { status: 200, headers: new Headers(), json: async () => (found ? { data: found[1] } : { errors: [{ message: `fake: no route for ${query.slice(0, 50)}` }] }) }
            }),
        )
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        process.stdout.isTTY = saved.isTTY
        process.stdout.columns = saved.columns as number
        process.stdout.rows = saved.rows as number
        for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
        Object.assign(process.env, savedEnv)
        rmSync(configDir, { recursive: true, force: true })
    })

    const person = () => {
        process.stdout.isTTY = true
        process.stdout.columns = 120
        process.stdout.rows = 40
        Object.assign(process.env, { TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8", SPACEBOY_NO_MOTION: "1" })
    }

    it("piped: the first production publish prints exactly what the second does, and records the marker", async () => {
        expect(await deploy()).toBe(0)
        const first = stdout.join("")
        expect(existsSync(marker())).toBe(true)
        stdout = []
        expect(await deploy()).toBe(0)
        expect(stdout.join("")).toBe(first)
        expect(first).not.toContain("\u001b[")
        expect(first).not.toContain("No pilot")
    })

    it("--json: the same JSON whether or not the marker exists", async () => {
        expect(await deploy("--json")).toBe(0)
        const first = stdout.join("")
        expect(JSON.parse(first)).toMatchObject({ id: "edp_1", status: "SUCCEEDED" })
        stdout = []
        expect(await deploy("--json")).toBe(0)
        expect(stdout.join("")).toBe(first)
    })

    it("an agent in a real terminal gets today's bytes and uses up the first publish", async () => {
        const piped = await (async () => (await deploy(), stdout.join("")))()
        rmSync(join(configDir, "published"), { recursive: true, force: true })
        stdout = []
        person()
        process.env["CLAUDECODE"] = "1"
        expect(await deploy()).toBe(0)
        expect(stdout.join("")).toBe(piped)
        expect(existsSync(marker())).toBe(true)
    })

    it("a person at a terminal sees the launch once: facts in the final frame, then nothing extra", async () => {
        person()
        expect(await deploy()).toBe(0)
        const first = stdout.join("").replace(/\u001b\[[0-9;]*m/g, "")
        expect(first).toContain("Published to production")
        expect(first).toContain("4f9c2e1 · 1m 48s")
        expect(first).toContain("Live: https://shop.spaceboy.app")
        expect(first).toContain("No pilot. Your agent flew it.")
        stdout = []
        expect(await deploy()).toBe(0)
        expect(stdout.join("")).not.toContain("No pilot")
    })

    it("a failed or development deploy never plays or records the launch", async () => {
        person()
        expect(await run(["deploy", "--project", "prj_1", "--target", "development", "--no-wait"])).toBe(0)
        expect(stdout.join("")).not.toContain("No pilot")
        expect(existsSync(marker())).toBe(false)
    })

    it("bare spaceboy: piped and --json-shaped callers get today's banner byte for byte; a person gets the art", async () => {
        expect(await run([])).toBe(0)
        expect(stdout.join("")).toBe(`${renderBanner(CLI_VERSION)}\n`)
        stdout = []
        person()
        expect(await run([])).toBe(0)
        const shown = stdout.join("").replace(/\u001b\[[0-9;]*m/g, "")
        expect(shown).toContain(`v${CLI_VERSION}`)
        expect(shown).toContain("The CLI for agents to build and host full-stack apps.")
        expect(shown.split("\n").length).toBeGreaterThan(renderBanner(CLI_VERSION).split("\n").length)
    })
})
