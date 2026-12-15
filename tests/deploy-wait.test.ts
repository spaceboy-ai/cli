import { fetchAnsweringAdmission } from "./admissionCheck.js"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { graphqlRequest, resetVersionWarningForTests } from "../src/client.js"
import { adoptionPolling } from "../src/commands/adopt.js"
import { deployPolling } from "../src/commands/deploy.js"
import { TransientApiError } from "../src/errors.js"
import { runCli } from "../src/program.js"

// These tests shell out to git/tar; on a loaded CI runner that is wall-clock bound, so
// the default 5 s per-test timeout is too tight. Bound them generously instead.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

// Friction entry 60: `spaceboy push --json` exited 1 on one HTTP 500 from a
// status poll while the deploy went on to succeed. A status read failing is
// not the deploy failing: waits ride out API outages and end on the deploy's
// real terminal state.

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const savedPolling = { ...deployPolling }
const savedAdoptionPolling = { ...adoptionPolling }

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

/** What a load balancer returns when the API is down: an HTML page. */
function nonJson(status: number) {
    return {
        status,
        ok: false,
        headers: new Headers(),
        json: async () => {
            throw new SyntaxError("Unexpected token '<'")
        },
    }
}

function stdoutJson(): unknown[] {
    // One JSON value per printJson call (pretty-printed); split on top-level starts.
    return stdoutLines
        .join("")
        .split(/\n(?=\{)/)
        .filter((chunk) => chunk.trim() !== "")
        .map((chunk) => JSON.parse(chunk) as unknown)
}

const deploy = (status: string, stage: string | null = null, extra: object = {}) => ({
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_dev",
    environmentName: "Dev",
    environmentMode: "DEVELOPMENT",
    status,
    stage,
    resultUrl: status === "SUCCEEDED" ? "https://notes.dev-sites.spaceboy.ai" : null,
    failureReason: null,
    createdTime: "2026-11-30T18:00:00Z",
    finishedAt: null,
    ...extra,
})

const adoption = (status: string, extra: object = {}) => ({
    id: "rad_1",
    projectId: "prj_1",
    status,
    sourceLabel: "app@abc",
    kernelBaseRef: null,
    archiveByteSize: 100,
    archiveSha256: "a".repeat(64),
    templateRef: null,
    report: {
        verdict: "CLEAN",
        digest: "d".repeat(64),
        fileCount: 1,
        totalBytes: 10,
        symlinkCount: 0,
        executableCount: 0,
        kernelContractVersion: 8,
        templateKernelContractVersion: 8,
        templateRef: null,
        ruleCounts: [],
        findings: [],
        findingsTruncated: false,
        kernelDriftPaths: [],
        templateModifiedPaths: [],
        templateDeletedPaths: [],
    },
    branch: null,
    commitSha: null,
    prNumber: null,
    prUrl: null,
    failureReason: null,
    createdTime: "2026-11-30T18:00:00Z",
    ...extra,
})

describe("deploy waits ride out API outages", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-deploy-wait-"))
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
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("push --json keeps waiting through a 500, a network error and a 502, and exits 0 with the deploy's SUCCEEDED", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--quiet", "-m", "init"])
        mkdirSync(join(repo, ".spaceboy"))
        writeFileSync(join(repo, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))

        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW") })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED") })
        mockGraphql({ environmentDeployById: deploy("RUNNING", "DEPLOYING_BACKEND") })
        fetchMock.mockResolvedValueOnce(nonJson(500))
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
        fetchMock.mockResolvedValueOnce({
            status: 502,
            ok: false,
            headers: new Headers(),
            json: async () => ({ errors: [{ message: "upstream connect error" }] }),
        })
        mockGraphql({ environmentDeployById: deploy("RUNNING", "DEPLOYING_BACKEND") })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED") })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(0)
        const values = stdoutJson()
        expect(values).toHaveLength(1)
        expect(values[0]).toMatchObject({ status: "SUCCEEDED", url: "https://notes.dev-sites.spaceboy.ai" })
        const stderr = stderrLines.join("")
        expect(stderr).toContain("Unexpected non-JSON response from the API (HTTP 500). Retrying")
        expect(stderr).toContain("the API is answering again (after 3 failed read(s))")
    })

    /** A committed, linked checkout to push. */
    function linkedRepo(): string {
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

    /** Every GraphQL body the CLI sent, parsed. */
    function sentBodies(): Array<{ query: string; variables?: { input?: Record<string, unknown> } }> {
        return fetchMock.mock.calls
            .map((call) => (call[1] as { body?: unknown } | undefined)?.body)
            .filter((body): body is string => typeof body === "string")
            .map((body) => JSON.parse(body) as { query: string; variables?: { input?: Record<string, unknown> } })
    }

    /** Through the merge: list, create, upload, submit, confirm, accept. */
    function mockThroughMerge(accepted: object = {}): void {
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW") })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00", ...accepted }) })
    }

    it("push records the development deploy with the confirmation, so the server requests it on accepting the merge", async () => {
        const repo = linkedRepo()
        mockThroughMerge({ deployId: "edp_1" })
        // The CLI still asks; the server answers with the deploy it already started.
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED") })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED") })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(0)
        const confirm = sentBodies().find((body) => body.query.includes("confirmRepoAdoption"))!
        expect(confirm.variables?.input).toMatchObject({ adoptionId: "rad_1", deployAfterAccept: "DEVELOPMENT" })
        // The deploy call names its push, so the server matches it to this adoption.
        const request = sentBodies().find((body) => body.query.includes("userDidRequestEnvironmentDeploy"))!
        expect(request.variables?.input).toMatchObject({ trigger: "CLI_PUSH", pushAdoptionId: "rad_1" })
        expect(stdoutJson()[0]).toMatchObject({ status: "SUCCEEDED", deploy: { id: "edp_1" } })
    })

    it("push --no-deploy and push --target production record no deploy with the confirmation", async () => {
        const repo = linkedRepo()
        mockThroughMerge()
        mockGraphql({ hostedRepositoryChecks: null })
        await run(["--json", "push", "--source", repo, "--no-deploy"])
        const confirm = sentBodies().find((body) => body.query.includes("confirmRepoAdoption"))!
        expect(confirm.variables?.input).not.toHaveProperty("deployAfterAccept")
        expect(sentBodies().some((body) => body.query.includes("userDidRequestEnvironmentDeploy"))).toBe(false)

        fetchMock.mockReset()
        rmSync(repo, { recursive: true, force: true })
        const again = linkedRepo()
        mockThroughMerge()
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED", null, { environmentMode: "PRODUCTION" }) })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED", null, { environmentMode: "PRODUCTION" }) })
        await run(["--json", "push", "--source", again, "--target", "production"])
        const productionConfirm = sentBodies().find((body) => body.query.includes("confirmRepoAdoption"))!
        expect(productionConfirm.variables?.input).not.toHaveProperty("deployAfterAccept")
        const request = sentBodies().find((body) => body.query.includes("userDidRequestEnvironmentDeploy"))!
        expect(request.variables?.input).toMatchObject({ target: "PRODUCTION", trigger: "CLI_PUSH" })
    })

    it("an older server that does not know deployAfterAccept is asked again without it, and the push deploys as before", async () => {
        const repo = linkedRepo()
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        fetchMock.mockResolvedValueOnce({
            status: 400,
            ok: false,
            headers: new Headers(),
            json: async () => ({
                errors: [
                    {
                        // Exactly as the server's error formatter sends it
                        // (pinned by the backend RepoAdoptionTest).
                        message: 'Variable "$input" got an invalid value (not repeated here); Field "deployAfterAccept" is not defined by type "ConfirmRepoAdoptionInput".',
                        extensions: { code: "BAD_USER_INPUT" },
                    },
                ],
            }),
        })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW") })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
        fetchMock.mockResolvedValueOnce({
            status: 400,
            ok: false,
            headers: new Headers(),
            json: async () => ({
                errors: [
                    {
                        message: 'Variable "$input" got an invalid value (not repeated here); Field "pushAdoptionId" is not defined by type "UserDidRequestEnvironmentDeployInput".',
                        extensions: { code: "BAD_USER_INPUT" },
                    },
                ],
            }),
        })
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED") })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED") })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(0)
        const confirms = sentBodies().filter((body) => body.query.includes("confirmRepoAdoption"))
        expect(confirms).toHaveLength(2)
        expect(confirms[1]!.variables?.input).not.toHaveProperty("deployAfterAccept")
        const requests = sentBodies().filter((body) => body.query.includes("userDidRequestEnvironmentDeploy"))
        expect(requests).toHaveLength(2)
        expect(requests[0]!.variables?.input).toMatchObject({ pushAdoptionId: "rad_1" })
        expect(requests[1]!.variables?.input).not.toHaveProperty("pushAdoptionId")
        expect(stdoutJson()[0]).toMatchObject({ status: "SUCCEEDED" })
    })

    it("a lost answer to the deploy call reports the deploy the server started for the push, and follows it", async () => {
        const repo = linkedRepo()
        mockThroughMerge()
        // The deploy call never answers (the server requested the deploy on accepting).
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
        mockGraphql({ repoAdoption: adoption("ACCEPTED", { commitSha: "f00", deployId: "edp_1" }) })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED") })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(0)
        expect(stdoutJson()[0]).toMatchObject({ status: "SUCCEEDED", url: "https://notes.dev-sites.spaceboy.ai", deploy: { id: "edp_1" } })
        expect(stderrLines.join("")).toContain("following the deploy the server started for this push: edp_1")
    })

    it("a lost answer to the deploy call reports a gate's refusal recorded on the adoption", async () => {
        const repo = linkedRepo()
        mockThroughMerge()
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
        mockGraphql({ repoAdoption: adoption("ACCEPTED", { commitSha: "f00", deployRefusal: "This organization reached its limit of 30 deploys in an hour." }) })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(1)
        const [value] = stdoutJson() as Array<{ error: { code: string; message: string } }>
        expect(value!.error.code).toBe("DEPLOY_REFUSED")
        expect(value!.error.message).toContain("Merged into main (f00), but the deploy was refused: This organization reached its limit of 30 deploys in an hour.")
    })

    it("a lost answer with nothing recorded on the adoption (an older server) still says merged and how to check", async () => {
        const repo = linkedRepo()
        mockThroughMerge()
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
        mockGraphql({ repoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(1)
        const [value] = stdoutJson() as Array<{ error: { code: string; message: string } }>
        expect(value!.error.code).toBe("DEPLOY_REQUEST_UNKNOWN")
        expect(value!.error.message).toContain("Merged into main (f00), but the deploy request got no answer")
    })

    it("adoption show prints the push's deploy, or why it was not made", async () => {
        mockGraphql({ repoAdoption: adoption("ACCEPTED", { deployTarget: "DEVELOPMENT", deployRefusal: "The deploy after this merge could not be requested within 2 hours." }) })
        expect(await run(["projects", "adoption", "show", "rad_1"])).toBe(0)
        expect(stdoutLines.join("")).toContain("Deploy:    not made: The deploy after this merge could not be requested within 2 hours.")

        stdoutLines.length = 0
        mockGraphql({ repoAdoption: adoption("ACCEPTED", { deployTarget: "DEVELOPMENT", deployId: "edp_1" }) })
        expect(await run(["projects", "adoption", "show", "rad_1"])).toBe(0)
        expect(stdoutLines.join("")).toContain("Deploy:    edp_1")

        stdoutLines.length = 0
        mockGraphql({ repoAdoptions: [adoption("ACCEPTED", { deployTarget: "DEVELOPMENT", deployRefusal: "Deploy limit reached." })] })
        expect(await run(["projects", "adoption", "list", "--project", "prj_1"])).toBe(0)
        expect(stdoutLines.join("")).toContain("not made (see show)")
    })

    it("deploy --json exits 1 with the deploy's FAILED when the outage clears onto a failure", async () => {
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED") })
        fetchMock.mockResolvedValueOnce(nonJson(503))
        mockGraphql({ environmentDeployById: deploy("FAILED", null, { failureReason: "Migration 0004 failed" }) })

        const exitCode = await run(["--json", "deploy", "--project", "prj_1"])

        expect(exitCode).toBe(1)
        const values = stdoutJson() as Array<{ status?: string; error?: { message: string } }>
        expect(values[0]).toMatchObject({ status: "FAILED" })
        expect(values.at(-1)?.error?.message).toContain("Migration 0004 failed")
    })

    it("an outage outlasting the wait ends with DEPLOY_STATUS_UNKNOWN and the command that resumes the wait", async () => {
        fetchMock.mockResolvedValue(nonJson(500))

        const exitCode = await run(["--json", "deploys", "--deploy", "edp_1", "--wait", "--timeout", "0"])

        // 8, not 1: the deploy has not failed, the wait ended.
        expect(exitCode).toBe(8)
        const values = stdoutJson() as Array<{ error: { code: string; action: unknown; details: unknown } }>
        expect(values).toHaveLength(1)
        expect(values[0]!.error.code).toBe("DEPLOY_STATUS_UNKNOWN")
        expect(values[0]!.error.action).toEqual({ kind: "run_command", value: "spaceboy deploys --deploy edp_1 --wait" })
        expect(values[0]!.error.details).toMatchObject({ deployId: "edp_1" })
    })

    it("a timeout while the deploy still runs names DEPLOY_WAIT_TIMEOUT and the resume command", async () => {
        fetchMock.mockImplementation(async () => {
            // Let the clock pass the zero-minute deadline before answering.
            await new Promise((resolve) => setTimeout(resolve, 2))
            return { status: 200, ok: true, headers: new Headers(), json: async () => ({ data: { environmentDeployById: deploy("RUNNING", "DEPLOYING_BACKEND") } }) }
        })

        const exitCode = await run(["--json", "deploys", "--deploy", "edp_1", "--wait", "--timeout", "0"])

        expect(exitCode).toBe(8)
        const [value] = stdoutJson() as Array<{ error: { code: string; message: string; action: unknown } }>
        expect(value!.error.code).toBe("DEPLOY_WAIT_TIMEOUT")
        expect(value!.error.message).toContain("still running on the server")
        expect(value!.error.action).toEqual({ kind: "run_command", value: "spaceboy deploys --deploy edp_1 --wait" })
    })

    it("an authentication failure during the wait is not retried", async () => {
        fetchMock.mockResolvedValueOnce({ status: 401, ok: false, headers: new Headers(), json: async () => ({}) })

        const exitCode = await run(["--json", "deploys", "--deploy", "edp_1", "--wait"])

        expect(exitCode).toBe(3)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("deploys --deploy --wait resumes a wait: exit 0 on SUCCEEDED, one JSON value", async () => {
        mockGraphql({ environmentDeployById: deploy("RUNNING", "DEPLOYING_BACKEND") })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED") })

        const exitCode = await run(["--json", "deploys", "--deploy", "edp_1", "--wait"])

        expect(exitCode).toBe(0)
        const values = stdoutJson()
        expect(values).toEqual([expect.objectContaining({ id: "edp_1", status: "SUCCEEDED" })])
    })

    it("deploys wait ends on SUCCEEDED (FINALIZING) at once, with the app URL and endpoints", async () => {
        // Benchmark round 1: a wait looked stuck after SUCCEEDED (FINALIZING).
        // FINALIZING is post-success bookkeeping: the deploy is usable, so the
        // wait returns on the first read that says SUCCEEDED, never polls again.
        mockGraphql({ environmentDeployById: deploy("RUNNING", "DEPLOYING_BACKEND") })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED", "FINALIZING") })
        mockGraphql({
            environmentInfrastructure: {
                id: "efi_1",
                environmentId: "env_dev",
                status: "READY",
                deploySlug: "notes-dev",
                hostingUrl: "https://notes.dev-sites.spaceboy.ai",
                graphqlUrl: "https://fn.test/notes__graphql__request__api",
                failureReason: null,
            },
        })

        const exitCode = await run(["--json", "deploys", "wait", "edp_1"])

        expect(exitCode).toBe(0)
        expect(fetchMock).toHaveBeenCalledTimes(3)
        const [value] = stdoutJson() as Array<{ status: string; stage: string; url: string; endpoints: { appUrl: string; functionsBaseUrl: string } }>
        expect(value).toMatchObject({ status: "SUCCEEDED", stage: "FINALIZING", url: "https://notes.dev-sites.spaceboy.ai" })
        expect(value!.endpoints.functionsBaseUrl).toBe("https://fn.test/notes__")
        expect(stderrLines.join("")).toContain("Deploy edp_1: SUCCEEDED (FINALIZING)")
    })

    it("deploys wait prints the app URL for a person when it succeeds", async () => {
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED", "FINALIZING") })
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")) // endpoints are best-effort

        const exitCode = await run(["deploys", "wait", "edp_1"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("App:        https://notes.dev-sites.spaceboy.ai")
    })

    it("deploys --deploy --wait on a failed deploy exits 1 with one error value carrying the deploy", async () => {
        mockGraphql({ environmentDeployById: deploy("FAILED", null, { failureReason: "Build failed" }) })

        const exitCode = await run(["--json", "deploys", "--deploy", "edp_1", "--wait"])

        expect(exitCode).toBe(1)
        const values = stdoutJson() as Array<{ error: { code: string; details: { status: string } } }>
        expect(values).toHaveLength(1)
        expect(values[0]!.error.code).toBe("DEPLOY_FAILED")
        expect(values[0]!.error.details.status).toBe("FAILED")
    })

    it("--wait without --deploy is a usage error", async () => {
        expect(await run(["deploys", "--project", "prj_1", "--wait"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("the client classifies 5xx, 429 and network failures as transient, and a GraphQL error on 200 as not", async () => {
        fetchMock.mockResolvedValueOnce(nonJson(504))
        await expect(graphqlRequest("{ x }")).rejects.toBeInstanceOf(TransientApiError)
        fetchMock.mockResolvedValueOnce({ status: 429, ok: false, headers: new Headers(), json: async () => ({ errors: [{ message: "slow down" }] }) })
        await expect(graphqlRequest("{ x }")).rejects.toBeInstanceOf(TransientApiError)
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
        await expect(graphqlRequest("{ x }")).rejects.toBeInstanceOf(TransientApiError)
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ errors: [{ message: "Deploy not found" }] }) })
        const error = await graphqlRequest("{ x }").catch((caught: unknown) => caught)
        expect(error).not.toBeInstanceOf(TransientApiError)
        expect((error as Error).message).toBe("Deploy not found")
    })
})
