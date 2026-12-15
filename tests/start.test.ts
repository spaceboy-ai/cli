import { execFileSync } from "node:child_process"
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { repositoryReadyPolling } from "../src/commands/init.js"
import { runCli } from "../src/program.js"
import { CLI_VERSION } from "../src/version.js"

// These tests shell out to git/tar; on a loaded CI runner that is wall-clock bound, so
// the default 5 s per-test timeout is too tight. Bound them generously instead.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
let savedCwd: string
const fetchMock = vi.fn()
const savedPolling = { ...repositoryReadyPolling }

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data, errors }) })
}

function queries(): string[] {
    return fetchMock.mock.calls.map((call) => String((call[1] as { body?: string } | undefined)?.body ?? ""))
}

function starterTarball(manifest?: object): string {
    const archiveRoot = join(scratch, "archive")
    mkdirSync(join(archiveRoot, "owner-repo-abc1234"), { recursive: true })
    writeFileSync(join(archiveRoot, "owner-repo-abc1234", "AGENTS.md"), "# Agents\n")
    if (manifest !== undefined) {
        writeFileSync(join(archiveRoot, "owner-repo-abc1234", "repobot.deploy.json"), `${JSON.stringify(manifest, null, 4)}\n`)
    }
    const tarball = join(scratch, "repo.tar.gz")
    execFileSync("tar", ["-czf", tarball, "-C", archiveRoot, "owner-repo-abc1234"])
    return tarball
}

const account = { id: "acct_1", name: "x", slug: "x", planCode: "FREE", billingStatus: "NONE", projectCount: 0, maxProjects: 10, canUseApi: true, paidSiteQuantity: 0, paidAppQuantity: 0 }

function mockStarterDownload(manifest?: object): void {
    mockGraphql({ createProjectSourceDownload: { url: "https://codeload.test/x", ref: "main", expiresAt: "x" } })
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(createReadStream(starterTarball(manifest))) })
}

const loginCreated = {
    createCliLogin: {
        deviceCode: "dev_code",
        userCode: "ABCD-EFGH",
        verificationUrl: "https://spaceboy.test/cli/login?code=ABCD-EFGH",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        pollIntervalSeconds: 0,
    },
}

describe("spaceboy start", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        savedCwd = process.cwd()
        scratch = realpathSync(mkdtempSync(join(tmpdir(), "spaceboy-start-test-")))
        process.chdir(scratch)
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        delete process.env["SPACEBOY_API_KEY"]
        repositoryReadyPolling.intervalMs = 0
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
        Object.assign(repositoryReadyPolling, savedPolling)
        process.chdir(savedCwd)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_URL"]
        delete process.env["SPACEBOY_API_KEY"]
    })

    it("with no key and no terminal, hands out the login link and exits 3; the rerun resumes that login and finishes", async () => {
        mockGraphql(loginCreated)

        expect(await run(["--json", "start", "--name", "Notes App"])).toBe(3)
        const refused = JSON.parse(stdoutLines.join(""))
        expect(refused.error.action).toEqual({ kind: "open_url", value: loginCreated.createCliLogin.verificationUrl })
        expect(refused.error.details).toMatchObject({ event: "verification", userCode: "ABCD-EFGH", next: 'spaceboy start --name "Notes App"' })
        expect(JSON.parse(readFileSync(join(scratch, "config.json"), "utf8")).pendingLogin.deviceCode).toBe("dev_code")

        // Second run: the same login is approved; no new code is minted.
        stdoutLines = []
        fetchMock.mockReset()
        mockGraphql({ pollCliLogin: { status: "CLAIMED", token: "rbk_new", email: "a@b.test", accountId: null, accountName: null } })
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: null, accounts: [] } })
        mockGraphql({ ensureFirstOrganization: { created: true, account: { ...account, id: "acct_1", name: "A's workspace" } } })
        mockGraphql({ createProject: { id: "prj_1", accountId: "acct_1", name: "Notes App", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockGraphql(undefined, [{ message: "The project's repository is not ready yet. Try again in a minute.", extensions: { code: "FAILED_PRECONDITION" } }])
        mockGraphql({ createProjectSourceDownload: { url: "https://codeload.test/x", ref: "main", expiresAt: "x" } })
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(createReadStream(starterTarball())) })

        expect(await run(["--json", "start", "--name", "Notes App"])).toBe(0)

        const sent = queries()
        expect(sent.some((query) => query.includes("createCliLogin"))).toBe(false)
        // No --org-name: the server creates and names the first organization.
        expect(sent.some((query) => query.includes("ensureFirstOrganization"))).toBe(true)
        expect(sent.some((query) => query.includes("createAccount("))).toBe(false)
        expect(stderrLines.join("")).toContain(`Created organization "A's workspace".`)
        expect(stderrLines.join("")).toContain(`Creating project "Notes App" in A's workspace...`)
        // --json: no progress lines while the repository is made (stdout stays one JSON value).
        expect(stderrLines.join("")).not.toContain("still being created")
        const create = JSON.parse(sent.find((query) => query.includes("createProject("))!)
        expect(create.variables.input.fields).toMatchObject({ name: "Notes App", templateKey: "repobot-auth" })
        const result = JSON.parse(stdoutLines.join(""))
        expect(result).toMatchObject({ projectId: "prj_1", dir: join(scratch, "notes-app") })
        expect(result.next).toContain("spaceboy push")
        expect(readFileSync(join(scratch, "notes-app", "AGENTS.md"), "utf8")).toBe("# Agents\n")
        const config = JSON.parse(readFileSync(join(scratch, "config.json"), "utf8"))
        expect(config.token).toBe("rbk_new")
        expect(config.pendingLogin).toBeUndefined()
    })

    it("in text mode, waiting for the repository prints progress lines with the time so far", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: account, accounts: [account] } })
        mockGraphql({ createProject: { id: "prj_1", accountId: "acct_1", name: "Notes App", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        const notReady = [{ message: "The project's repository is not ready yet. Try again in a minute.", extensions: { code: "FAILED_PRECONDITION" } }]
        mockGraphql(undefined, notReady)
        mockGraphql(undefined, notReady)
        mockStarterDownload()

        expect(await run(["start", "--name", "Notes App"])).toBe(0)

        const stderr = stderrLines.join("")
        expect(stderr).toContain("The project's repository is still being created (usually 30 to 60 s); waiting for it...")
        expect(stderr).toMatch(/still creating the repository \(\d+ s so far/)
    })

    it("with an explicit --org-name and no organization, creates that name as before", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: null, accounts: [] } })
        mockGraphql({ createAccount: { ...account, id: "acct_9", name: "Acme" } })
        mockGraphql({ createProject: { id: "prj_9", accountId: "acct_9", name: "notes", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockStarterDownload()

        expect(await run(["--json", "start", "--name", "notes", "--org-name", "Acme"])).toBe(0)

        const sent = queries()
        expect(sent.some((query) => query.includes("ensureFirstOrganization"))).toBe(false)
        const created = JSON.parse(sent.find((query) => query.includes("createAccount("))!)
        expect(created.variables.input.fields).toEqual({ name: "Acme", type: "PERSONAL" })
        expect(stderrLines.join("")).toContain('Creating organization "Acme"...')
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ projectId: "prj_9", dir: join(scratch, "notes") })
    })

    it("uses the organization the server already has for the user (created: false)", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: null, accounts: [] } })
        mockGraphql({ ensureFirstOrganization: { created: false, account: { ...account, id: "acct_team", name: "Team" } } })
        mockGraphql({ createProject: { id: "prj_3", accountId: "acct_team", name: "notes", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockStarterDownload()

        expect(await run(["start", "--name", "notes"])).toBe(0)

        expect(stderrLines.join("")).toContain('Using organization "Team".')
        expect(JSON.parse(readFileSync(join(scratch, "config.json"), "utf8")).accountId).toBe("acct_team")
    })

    it("asks the platform to deploy the untouched starter right after the download, says so and does not wait for it", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: account, accounts: [account] } })
        mockGraphql({ createProject: { id: "prj_5", accountId: "acct_1", name: "notes", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockStarterDownload()
        mockGraphql({ userDidRequestStarterPredeploy: { id: "edp_starter", status: "QUEUED", environmentId: "env_dev" } })

        expect(await run(["start", "--name", "notes"])).toBe(0)

        const sent = queries()
        const request = JSON.parse(sent.find((query) => query.includes("userDidRequestStarterPredeploy("))!)
        expect(request.variables.input).toEqual({ projectId: "prj_5" })
        // Asked once, and nothing polls the deploy afterwards.
        expect(sent.filter((query) => query.includes("userDidRequestStarterPredeploy(")).length).toBe(1)
        expect(sent.some((query) => query.includes("environmentDeployById"))).toBe(false)
        expect(stderrLines.join("")).toContain("Deploying the untouched starter to development in the background (deploy edp_starter)")
        expect(stdoutLines.join("")).toContain("spaceboy push")
        expect(stdoutLines.join("")).toContain("/docs/agents/build-a-full-stack-app.md")
        expect(stdoutLines.join("")).toContain("spaceboy url <function>")
    })

    it("--json carries the starter deploy; a server that does not do it (null) or does not know the mutation changes nothing", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: account, accounts: [account] } })
        mockGraphql({ createProject: { id: "prj_6", accountId: "acct_1", name: "one", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockStarterDownload()
        mockGraphql({ userDidRequestStarterPredeploy: { id: "edp_6", status: "QUEUED", environmentId: "env_dev" } })
        expect(await run(["--json", "start", "--name", "one"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ projectId: "prj_6", starterDeploy: { id: "edp_6", status: "QUEUED" } })

        for (const [name, answer] of [
            ["two", () => mockGraphql({ userDidRequestStarterPredeploy: null })],
            ["three", () => mockGraphql(undefined, [{ message: 'Cannot query field "userDidRequestStarterPredeploy" on type "Mutation".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }])],
        ] as const) {
            stdoutLines = []
            stderrLines = []
            mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: account, accounts: [account] } })
            mockGraphql({ createProject: { id: `prj_${name}`, accountId: "acct_1", name, environmentCount: 0, createdTime: "x" } })
            mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
            mockStarterDownload()
            answer()
            expect(await run(["--json", "start", "--name", name])).toBe(0)
            const result = JSON.parse(stdoutLines.join(""))
            expect(result.projectId).toBe(`prj_${name}`)
            expect(result.starterDeploy).toBeUndefined()
            expect(stderrLines.join("")).not.toContain("untouched starter")
        }
    })

    it("with an organization already, creates none", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: { ...account, name: "Mine" }, accounts: [] } })
        mockGraphql({ createProject: { id: "prj_4", accountId: "acct_1", name: "notes", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockStarterDownload()

        expect(await run(["--json", "start", "--name", "notes"])).toBe(0)

        const sent = queries()
        expect(sent.some((query) => query.includes("ensureFirstOrganization") || query.includes("createAccount("))).toBe(false)
        expect(stderrLines.join("")).toContain("Creating project \"notes\" in Mine...")
    })

    it("re-running in a folder it already set up creates nothing", async () => {
        mkdirSync(join(scratch, "notes", ".spaceboy"), { recursive: true })
        writeFileSync(join(scratch, "notes", ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))

        expect(await run(["--json", "start", "--name", "notes"])).toBe(0)

        expect(fetchMock).not.toHaveBeenCalled()
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ projectId: "prj_1", dir: join(scratch, "notes") })
    })

    it("refuses a non-empty folder it did not set up, before logging in", async () => {
        mkdirSync(join(scratch, "notes"))
        writeFileSync(join(scratch, "notes", "x.txt"), "x")

        expect(await run(["start", "--name", "notes"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("--platforms writes the phone apps into repobot.deploy.json and commits them; a rerun changes nothing", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: account, accounts: [account] } })
        mockGraphql({ createProject: { id: "prj_5", accountId: "acct_1", name: "notes", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockStarterDownload({ templateKey: "repobot-auth", capabilities: ["AUTH"] })

        expect(await run(["--json", "start", "--name", "notes", "--platforms", "android,IOS"])).toBe(0)

        const dir = join(scratch, "notes")
        const result = JSON.parse(stdoutLines.join(""))
        expect(result).toMatchObject({ projectId: "prj_5", dir, platforms: ["WEB", "IOS", "ANDROID"] })
        expect(result.nextSteps[0]).toBe("cd notes")
        expect(result.nextSteps).toEqual(expect.arrayContaining([expect.stringContaining("spaceboy push"), expect.stringContaining("Xcode")]))
        const manifest = JSON.parse(readFileSync(join(dir, "repobot.deploy.json"), "utf8"))
        expect(manifest).toEqual({ templateKey: "repobot-auth", capabilities: ["AUTH"], platforms: ["WEB", "IOS", "ANDROID"] })
        const log = execFileSync("git", ["-C", dir, "log", "--format=%s"], { encoding: "utf8" }).trim().split("\n")
        expect(log[0]).toBe("Turn on the iOS and Android apps")
        expect(log).toHaveLength(2)
        expect(execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" })).toBe("")

        stdoutLines = []
        fetchMock.mockReset()
        expect(await run(["--json", "start", "--name", "notes", "--platforms", "ios"])).toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ projectId: "prj_5", platforms: ["WEB", "IOS", "ANDROID"] })
        expect(execFileSync("git", ["-C", dir, "log", "--format=%s"], { encoding: "utf8" }).trim().split("\n")).toHaveLength(2)
    })

    it("--platforms refuses an unknown platform and the blank starter before any request", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        expect(await run(["--json", "start", "--name", "notes", "--platforms", "windows"])).toBe(2)
        expect(JSON.parse(stdoutLines.join("")).error.message).toContain('Unknown platform "windows"')
        expect(await run(["start", "--name", "notes", "--platforms", "ios", "--template", "blank"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("--platforms without a manifest in the checkout names the API command instead", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ currentUser: { id: "u1", email: "a@b.test", username: "a", currentAccount: account, accounts: [account] } })
        mockGraphql({ createProject: { id: "prj_6", accountId: "acct_1", name: "notes", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
        mockStarterDownload()

        expect(await run(["--json", "start", "--name", "notes", "--platforms", "ios"])).toBe(0)

        const result = JSON.parse(stdoutLines.join(""))
        expect(result.platforms).toBeNull()
        expect(result.next).toContain("spaceboy platforms enable ios")
    })

    it("SPACEBOY_START_RERUN names the command a wrapper wants run again", async () => {
        process.env["SPACEBOY_START_RERUN"] = "npx create-spaceboy-app notes --ios"
        try {
            mockGraphql(loginCreated)
            expect(await run(["--json", "start", "--name", "notes"])).toBe(3)
            const refused = JSON.parse(stdoutLines.join(""))
            expect(refused.error.details.next).toBe("npx create-spaceboy-app notes --ios")
            expect(refused.error.message).toContain("Then run `npx create-spaceboy-app notes --ios` again")
        } finally {
            delete process.env["SPACEBOY_START_RERUN"]
        }
    })

    it("projects create maps --template full-stack to the full-stack starter's key", async () => {
        process.env["SPACEBOY_API_KEY"] = "rbk_test"
        mockGraphql({ createProject: { id: "prj_2", accountId: "acct_1", name: "n", environmentCount: 0, createdTime: "x" } })
        mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })

        expect(await run(["--json", "projects", "create", "--name", "n", "--template", "full-stack"])).toBe(0)
        expect(JSON.parse(queries()[0]!).variables.input.fields.templateKey).toBe("repobot-auth")
    })
})

describe("capability checks", () => {
    beforeEach(() => {
        stdoutLines = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdoutLines.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("an unknown command fails, even with --help after it", async () => {
        expect(await run(["nosuchcommand", "--help"])).toBe(2)
        expect(await run(["--json", "nosuchcommand"])).toBe(2)
        expect(JSON.parse(stdoutLines.join("")).error.message).toContain('Unknown command "nosuchcommand"')
    })

    it("--version --json lists the version and the commands", async () => {
        expect(await run(["--version", "--json"])).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.version).toBe(CLI_VERSION)
        expect(output.commands).toEqual(expect.arrayContaining(["start", "init", "push", "deploy"]))
    })
})
