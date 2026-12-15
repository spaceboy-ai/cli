import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { deployPolling } from "../src/commands/deploy.js"
import { jobsPolling } from "../src/commands/jobs.js"
import { runCli } from "../src/program.js"

// Benchmark round 1: agents waited ~2 minutes for the 5-minute scheduler to
// see a new job run, and one tick returned 409 while the deploy finished.
// `spaceboy jobs run <name>` ticks now, after any deploy in progress, and
// reports the run row the tick recorded.

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const savedPolling = { ...jobsPolling }
const savedDeployPolling = { ...deployPolling }

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

function mockGraphqlError(error: object): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data: null, errors: [error] }) })
}

function bodies(): Array<{ query: string; variables: { input: Record<string, unknown> } }> {
    return fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as { body: string }).body)) as { query: string; variables: { input: Record<string, unknown> } })
}

function stdoutJson(): unknown {
    return JSON.parse(stdoutLines.join(""))
}

const requestedAt = "2026-12-14T16:20:00.000Z"
const tick = { userDidRequestEnvironmentJobsTick: { environmentId: "env_dev", requestedAt } }
const jobRun = (status: string, extra: object = {}) => ({
    id: "jr_1",
    jobName: "sync-traffic",
    scheduledFor: "2026-12-14T03:00:00Z",
    startedAt: "2026-12-14T16:20:01.500Z",
    finishedAt: status === "RUNNING" ? null : "2026-12-14T16:20:03Z",
    status,
    error: null,
    ...extra,
})
const runs = (...rows: object[]) => ({ environmentJobRuns: { runs: rows, totalCount: rows.length } })

describe("spaceboy jobs run", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-jobs-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        jobsPolling.intervalMs = 0
        jobsPolling.graceMs = 0
        deployPolling.intervalMs = 0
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
        Object.assign(jobsPolling, savedPolling)
        Object.assign(deployPolling, savedDeployPolling)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("ticks now and follows the job's new run to SUCCEEDED (exit 0, one JSON value)", async () => {
        jobsPolling.graceMs = 60_000
        mockGraphql(tick)
        mockGraphql(runs()) // the tick has not claimed it yet
        mockGraphql(runs(jobRun("RUNNING")))
        mockGraphql(runs(jobRun("SUCCEEDED")))

        const exitCode = await run(["--json", "jobs", "run", "sync-traffic", "--environment", "env_dev"])

        expect(exitCode).toBe(0)
        expect(stdoutJson()).toMatchObject({ jobName: "sync-traffic", outcome: "RAN", requestedAt, run: { id: "jr_1", status: "SUCCEEDED" } })
        const sent = bodies()
        expect(sent[0]!.query).toContain("userDidRequestEnvironmentJobsTick")
        expect(sent[0]!.variables.input).toEqual({ environmentId: "env_dev" })
        expect(sent[1]!.variables.input).toMatchObject({ environmentId: "env_dev", jobName: "sync-traffic" })
    })

    it("waits for the environment's deploy in progress, then ticks (never during the deploy)", async () => {
        const busy = {
            code: "DEPLOY_IN_PROGRESS",
            deployId: "edp_busy",
            environmentId: "env_dev",
            status: "RUNNING",
            stage: "FINALIZING",
            trigger: "CLI_PUSH",
            branch: "main",
            commitSha: null,
            createdTime: "2026-12-14T16:15:00Z",
            queuePosition: 1,
            next: "spaceboy deploys wait edp_busy",
        }
        mockGraphqlError({ message: "This environment is deploying", extensions: { code: "FAILED_PRECONDITION", deployInProgress: busy } })
        mockGraphql({ environmentDeployById: { id: "edp_busy", environmentId: "env_dev", status: "SUCCEEDED", stage: "FINALIZING", createdTime: "2026-12-14T16:15:00Z" } })
        mockGraphql(tick)
        mockGraphql(runs(jobRun("SUCCEEDED")))

        const exitCode = await run(["--json", "jobs", "run", "sync-traffic", "--environment", "env_dev"])

        expect(exitCode).toBe(0)
        expect(stderrLines.join("")).toContain("The environment is deploying (edp_busy is RUNNING (FINALIZING))")
        const queries = bodies().map((body) => body.query)
        expect(queries[0]).toContain("userDidRequestEnvironmentJobsTick")
        expect(queries[1]).toContain("environmentDeployById")
        expect(queries[2]).toContain("userDidRequestEnvironmentJobsTick")
    })

    it("reports a job that already ran for its latest due time instead of claiming a new run", async () => {
        mockGraphql(tick)
        mockGraphql(runs(jobRun("SUCCEEDED", { startedAt: "2026-12-14T16:10:02Z" })))

        const exitCode = await run(["--json", "jobs", "run", "sync-traffic", "--environment", "env_dev"])

        expect(exitCode).toBe(0)
        expect(stdoutJson()).toMatchObject({ outcome: "ALREADY_RAN", run: { id: "jr_1", startedAt: "2026-12-14T16:10:02Z" } })
    })

    it("exits 1 with the job's error when its run FAILED", async () => {
        mockGraphql(tick)
        mockGraphql(runs(jobRun("FAILED", { error: "GitHub said 401" })))

        const exitCode = await run(["--json", "jobs", "run", "sync-traffic", "--environment", "env_dev"])

        expect(exitCode).toBe(1)
        const value = stdoutJson() as { error: { code: string; message: string } }
        expect(value.error.code).toBe("JOB_FAILED")
        expect(value.error.message).toContain("GitHub said 401")
    })

    it("a job with no run at all after the tick is not known to the app: exit 1 naming the registry", async () => {
        mockGraphql(tick)
        mockGraphql(runs())

        const exitCode = await run(["--json", "jobs", "run", "sync-trafic", "--environment", "env_dev"])

        expect(exitCode).toBe(1)
        const value = stdoutJson() as { error: { code: string; message: string } }
        expect(value.error.code).toBe("JOB_RUN_NOT_FOUND")
        expect(value.error.message).toContain("JobsRegistry.ts")
    })

    it("--no-wait returns once the tick is requested", async () => {
        mockGraphql(tick)

        const exitCode = await run(["--json", "jobs", "run", "sync-traffic", "--environment", "env_dev", "--no-wait"])

        expect(exitCode).toBe(0)
        expect(stdoutJson()).toMatchObject({ outcome: "REQUESTED", next: "spaceboy jobs runs sync-traffic --environment env_dev" })
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("jobs runs lists the ledger", async () => {
        mockGraphql(runs(jobRun("SUCCEEDED")))

        const exitCode = await run(["jobs", "runs", "sync-traffic", "--environment", "env_dev"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("jr_1")
        expect(stdoutLines.join("")).toContain("SUCCEEDED")
    })
})
