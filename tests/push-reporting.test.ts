import { fetchAnsweringAdmission } from "./admissionCheck.js"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { apiRequestTimeouts, graphqlRequest, resetVersionWarningForTests } from "../src/client.js"
import { adoptionPolling, uploadRetryDelaysMs, uploadStallTimeoutMs } from "../src/commands/adopt.js"
import { deployPolling } from "../src/commands/deploy.js"
import { TransientApiError } from "../src/errors.js"
import { runCli } from "../src/program.js"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

// Friction 170-172 (soak 3): a push that hung 45 minutes after failed upload
// retries, a finished deploy printed minutes late, a stranded adoption that
// blocked the next push, and `orgs create` changing the default silently.

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const savedPolling = { ...deployPolling }
const savedAdoptionPolling = { ...adoptionPolling }
const savedTimeouts = { ...apiRequestTimeouts }
const savedStall = uploadStallTimeoutMs.value
const savedDelays = [...uploadRetryDelaysMs]

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

/** A request that never answers; it fails only when its abort signal fires, as a stalled socket does. */
function hang(_url: string, init: { signal?: AbortSignal }): Promise<never> {
    return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")))
    })
}

const queries = (): string[] => fetchMock.mock.calls.map((call) => String((call[1] as { body?: string }).body ?? ""))

const adoption = (status: string, extra: object = {}) => ({
    id: "rad_1",
    projectId: "prj_1",
    status,
    sourceLabel: "app@abc",
    kernelBaseRef: null,
    archiveByteSize: 100,
    archiveSha256: "a".repeat(64),
    templateRef: null,
    report: null,
    branch: null,
    commitSha: null,
    prNumber: null,
    prUrl: null,
    failureReason: null,
    createdTime: "2026-12-03T14:00:00Z",
    ...extra,
})

const deploy = (status: string, stage: string | null = null) => ({
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_dev",
    environmentName: "Development",
    environmentMode: "DEVELOPMENT",
    status,
    stage,
    trigger: "CLI_PUSH",
    commitSha: null,
    resultUrl: null,
    failureReason: null,
    createdTime: "2026-12-03T16:15:00Z",
})

function makeRepo(): string {
    const repo = join(scratch, "app")
    mkdirSync(repo)
    execFileSync("git", ["-C", repo, "init", "--quiet"])
    writeFileSync(join(repo, "README.md"), "hi\n")
    execFileSync("git", ["-C", repo, "add", "-A"])
    execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--quiet", "-m", "init"])
    mkdirSync(join(repo, ".spaceboy"))
    writeFileSync(join(repo, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))
    return repo
}

describe("push reporting and stranded adoptions", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-push-reporting-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        deployPolling.intervalMs = 0
        deployPolling.maxBackoffMs = 0
        adoptionPolling.intervalMs = 0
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
        vi.stubGlobal("fetch", fetchAnsweringAdmission(fetchMock))
        fetchMock.mockReset()
    })

    afterEach(() => {
        Object.assign(deployPolling, savedPolling)
        Object.assign(adoptionPolling, savedAdoptionPolling)
        Object.assign(apiRequestTimeouts, savedTimeouts)
        uploadStallTimeoutMs.value = savedStall
        uploadRetryDelaysMs.splice(0, uploadRetryDelaysMs.length, ...savedDelays)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("push ends promptly when the archive upload stalls on every attempt, naming the adoption and how to cancel it", async () => {
        const repo = makeRepo()
        uploadRetryDelaysMs.splice(0, uploadRetryDelaysMs.length, 0, 0, 0)
        uploadStallTimeoutMs.value = 30
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockImplementation(hang as never)

        const startedAt = Date.now()
        const exitCode = await run(["--json", "push", "--source", repo])

        expect(Date.now() - startedAt).toBeLessThan(10_000)
        expect(exitCode).toBe(1)
        const output = JSON.parse(stdoutLines.join("")) as { error: { message: string; action: unknown } }
        expect(output.error.message).toContain("adoption rad_1 failed after 4 attempts: no progress for")
        expect(output.error.message).toContain("Nothing was merged")
        expect(output.error.message).toContain("spaceboy projects adoption cancel rad_1")
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy projects adoption cancel rad_1" })
        expect(fetchMock.mock.calls.filter((call) => (call[1] as { method?: string }).method === "PUT")).toHaveLength(4)
    })

    it("a graphql call that never answers is abandoned at its timeout as a transient error", async () => {
        fetchMock.mockImplementation(hang as never)

        const error = await graphqlRequest("query { x }", undefined, { timeoutMs: 20 }).catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(TransientApiError)
        expect((error as TransientApiError).timedOut).toBe(true)
        expect((error as TransientApiError).message).toContain("did not answer within")
    })

    it("a status read that stalls does not delay the terminal state: it is cut off and asked again at once", async () => {
        apiRequestTimeouts.statusMs = 20
        deployPolling.intervalMs = 60_000 // a backoff or poll sleep after the stall would blow the time bound below
        fetchMock.mockImplementationOnce(hang as never)
        mockGraphql({ environmentDeployById: deploy("FAILED") })

        const startedAt = Date.now()
        const exitCode = await run(["--json", "deploys", "--deploy", "edp_1", "--wait"])

        expect(Date.now() - startedAt).toBeLessThan(5_000)
        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("did not answer within")
        expect(stdoutLines.join("")).toContain("FAILED")
    })

    it("push supersedes your own earlier pending adoption that merged nothing, and says so", async () => {
        const repo = makeRepo()
        mockGraphql({ repoAdoptions: [adoption("AWAITING_UPLOAD", { id: "rad_old", requestedByUserId: "usr_1" })] })
        mockGraphql({ currentUser: { id: "usr_1", email: "a@b.test", username: "a", accounts: [], currentAccount: null } })
        mockGraphql({ cancelRepoAdoption: adoption("CANCELLED", { id: "rad_old" }) })
        fetchMock.mockRejectedValue(new TypeError("stop here")) // the fresh adoption is not under test

        await run(["--json", "push", "--source", repo])

        const sent = queries()
        const cancel = sent.find((query) => query.includes("cancelRepoAdoption"))!
        expect(JSON.parse(cancel).variables.input).toEqual({ adoptionId: "rad_old" })
        expect(sent.some((query) => query.includes("createRepoAdoption"))).toBe(true)
        expect(stderrLines.join("")).toContain("Superseded your earlier AWAITING_UPLOAD adoption rad_old")
    })

    it("push leaves another person's pending adoption alone and prints the exact cancel command", async () => {
        const repo = makeRepo()
        mockGraphql({ repoAdoptions: [adoption("AWAITING_CONFIRMATION", { id: "rad_theirs", requestedByUserId: "usr_2" })] })
        mockGraphql({ currentUser: { id: "usr_1", email: "a@b.test", username: "a", accounts: [], currentAccount: null } })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(1)
        const output = JSON.parse(stdoutLines.join("")) as { error: { action: unknown } }
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy projects adoption cancel rad_theirs" })
        expect(queries().some((query) => query.includes("cancelRepoAdoption"))).toBe(false)
    })

    it("projects adoption cancel accepts --project: it cancels the project's pending adoption without an id", async () => {
        mockGraphql({ repoAdoptions: [adoption("WRITING", { id: "rad_w" }), adoption("AWAITING_UPLOAD", { id: "rad_u" })] })
        mockGraphql({ cancelRepoAdoption: adoption("CANCELLED", { id: "rad_u" }) })

        const exitCode = await run(["projects", "adoption", "cancel", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        expect(JSON.parse(queries()[1]!).variables.input).toEqual({ adoptionId: "rad_u" })
        expect(stdoutLines.join("")).toContain("rad_u: CANCELLED")
    })

    it("projects adoption cancel <id> --project refuses an adoption of another project", async () => {
        mockGraphql({ repoAdoption: adoption("AWAITING_UPLOAD", { id: "rad_u", projectId: "prj_other" }) })

        const exitCode = await run(["projects", "adoption", "cancel", "rad_u", "--project", "prj_1"])

        expect(exitCode).toBe(2)
        expect(queries().some((query) => query.includes("cancelRepoAdoption"))).toBe(false)
    })

    describe("orgs create", () => {
        const created = {
            createAccount: { id: "acct_new", name: "New Org", slug: "new-org", planCode: "FREE", billingStatus: "NONE", projectCount: 0, maxProjects: 1, canUseApi: true },
        }

        it("keeps making the new org the default, and says how to switch back", async () => {
            writeFileSync(process.env["SPACEBOY_CONFIG_PATH"]!, JSON.stringify({ accountId: "acct_old" }))
            mockGraphql(created)

            expect(await run(["orgs", "create", "--name", "New Org"])).toBe(0)

            expect(JSON.parse(readFileSync(process.env["SPACEBOY_CONFIG_PATH"]!, "utf8")).accountId).toBe("acct_new")
            expect(stderrLines.join("") + stdoutLines.join("")).toContain("To switch back: spaceboy orgs use acct_old")
        })

        it("--no-default leaves the default alone", async () => {
            writeFileSync(process.env["SPACEBOY_CONFIG_PATH"]!, JSON.stringify({ accountId: "acct_old" }))
            mockGraphql(created)

            expect(await run(["orgs", "create", "--name", "New Org", "--no-default"])).toBe(0)

            expect(JSON.parse(readFileSync(process.env["SPACEBOY_CONFIG_PATH"]!, "utf8")).accountId).toBe("acct_old")
            expect(stderrLines.join("") + stdoutLines.join("")).toContain("your default is unchanged")
        })
    })
})
