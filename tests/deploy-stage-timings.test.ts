import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { deployStageTimings, formatDeployStageTimings, formatDeployStepTimings } from "../src/commands/deploy.js"
import type { GqlDeploy } from "../src/operations.js"
import { runCli } from "../src/program.js"

/** A deploy shaped like a real development deploy: almost all of it DEPLOYING_BACKEND. */
const slowDeploy: GqlDeploy = {
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_1",
    environmentName: "Development",
    environmentMode: "DEVELOPMENT",
    status: "SUCCEEDED",
    stage: "FINALIZING",
    resultUrl: "https://notes.dev-sites.spaceboy.ai",
    failureReason: null,
    createdTime: "2026-11-30T18:15:25.069Z",
    finishedAt: "2026-11-30T18:25:11.919Z",
    trigger: "CLI_PUSH",
    branch: "main",
    commitSha: "c8649a506ffe6441868377043639f63940fa60b1",
    failureStage: null,
    failureClass: null,
    logCommand: null,
    backendOutcome: "DEPLOYED",
    backendServingCommitSha: null,
    stageHistory: [
        { stage: "CLONING", at: "2026-11-30T18:15:28.780Z" },
        { stage: "BUILDING", at: "2026-11-30T18:16:54.868Z" },
        { stage: "DEPLOYING_WEB", at: "2026-11-30T18:17:58.734Z" },
        { stage: "MIGRATING", at: "2026-11-30T18:18:27.460Z" },
        { stage: "DEPLOYING_BACKEND", at: "2026-11-30T18:18:28.905Z" },
        { stage: "FINALIZING", at: "2026-11-30T18:25:11.689Z" },
    ],
}

describe("deploy stage timings", () => {
    it("splits a deploy into the time each stage took, from creation to finish", () => {
        expect(deployStageTimings(slowDeploy)).toEqual([
            { stage: "STARTING", seconds: 4 },
            { stage: "CLONING", seconds: 86 },
            { stage: "BUILDING", seconds: 64 },
            { stage: "DEPLOYING_WEB", seconds: 29 },
            { stage: "MIGRATING", seconds: 1 },
            { stage: "DEPLOYING_BACKEND", seconds: 403 },
            { stage: "FINALIZING", seconds: 0 },
        ])
        expect(formatDeployStageTimings(slowDeploy)).toBe(
            "Stage times: STARTING 4s, CLONING 1m26s, BUILDING 1m04s, DEPLOYING_WEB 29s, MIGRATING 1s, DEPLOYING_BACKEND 6m43s, FINALIZING 0s; total 9m47s",
        )
    })

    it("a repeated stage (a heartbeat or retry re-report) adds up instead of listing twice", () => {
        const timings = deployStageTimings({
            ...slowDeploy,
            stageHistory: [
                { stage: "CLONING", at: "2026-11-30T18:15:28.780Z" },
                { stage: "DEPLOYING_BACKEND", at: "2026-11-30T18:16:28.780Z" },
                { stage: "DEPLOYING_BACKEND", at: "2026-11-30T18:20:28.780Z" },
                { stage: "FINALIZING", at: "2026-11-30T18:25:11.689Z" },
            ],
        })
        expect(timings.filter((timing) => timing.stage === "DEPLOYING_BACKEND")).toEqual([{ stage: "DEPLOYING_BACKEND", seconds: 523 }])
    })

    it("no history (an older server): nothing to say", () => {
        expect(deployStageTimings({ ...slowDeploy, stageHistory: undefined })).toEqual([])
        expect(formatDeployStageTimings({ ...slowDeploy, stageHistory: [] })).toBeUndefined()
    })
})

describe("deploy step timings", () => {
    const withSteps: GqlDeploy = {
        ...slowDeploy,
        stageHistory: slowDeploy.stageHistory!.map((event) =>
            event.stage === "CLONING"
                ? {
                      ...event,
                      steps: [
                          { name: "launch:machine-start", ms: 41_200 },
                          { name: "clone", ms: 2_140 },
                          { name: "sandbox:chown", ms: 63_000 },
                      ],
                  }
                : { ...event, steps: null },
        ),
    }

    it("carries steps on their stage, in recorded order, without changing stage seconds", () => {
        const cloning = deployStageTimings(withSteps).find((timing) => timing.stage === "CLONING")
        expect(cloning).toEqual({
            stage: "CLONING",
            seconds: 86,
            steps: [
                { name: "launch:machine-start", ms: 41_200 },
                { name: "clone", ms: 2_140 },
                { name: "sandbox:chown", ms: 63_000 },
            ],
        })
        expect(deployStageTimings(withSteps).find((timing) => timing.stage === "BUILDING")).toEqual({ stage: "BUILDING", seconds: 64 })
    })

    it("prints one line per stage that has steps, seconds with one decimal", () => {
        expect(formatDeployStepTimings(withSteps)).toEqual(["  CLONING: launch:machine-start 41.2s, clone 2.1s, sandbox:chown 63.0s"])
    })

    it("says how the deploy machine was obtained: launch: pooled or launch: cold, never as a timing", () => {
        const marked = (marker: string): GqlDeploy => ({
            ...withSteps,
            stageHistory: withSteps.stageHistory!.map((event) =>
                event.stage === "CLONING" ? { ...event, steps: [...event.steps!, { name: marker, ms: 0 }] } : event,
            ),
        })
        expect(formatDeployStepTimings(marked("launch:pooled"))).toEqual([
            "  CLONING: launch:machine-start 41.2s, clone 2.1s, sandbox:chown 63.0s",
            "  launch: pooled",
        ])
        expect(formatDeployStepTimings(marked("launch:cold")).at(-1)).toBe("  launch: cold")
    })

    it("no steps: no lines, and the stage times line is unchanged", () => {
        expect(formatDeployStepTimings(slowDeploy)).toEqual([])
        expect(formatDeployStageTimings(withSteps)).toBe(formatDeployStageTimings(slowDeploy))
    })

    it("a repeated stage merges its steps by name", () => {
        const timings = deployStageTimings({
            ...slowDeploy,
            stageHistory: [
                { stage: "CLONING", at: "2026-11-30T18:15:28.780Z", steps: [{ name: "a", ms: 1 }, { name: "b", ms: 2 }] },
                { stage: "CLONING", at: "2026-11-30T18:15:40.780Z", steps: [{ name: "a", ms: 5 }, { name: "c", ms: 3 }] },
                { stage: "FINALIZING", at: "2026-11-30T18:25:11.689Z" },
            ],
        })
        expect(timings.find((timing) => timing.stage === "CLONING")?.steps).toEqual([
            { name: "a", ms: 5 },
            { name: "b", ms: 2 },
            { name: "c", ms: 3 },
        ])
    })
})

describe("spaceboy deploys --deploy", () => {
    let scratch: string
    let stdoutLines: string[]
    let stderrLines: string[]
    const fetchMock = vi.fn()

    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = realpathSync(mkdtempSync(join(tmpdir(), "spaceboy-stage-test-")))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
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
        fetchMock.mockResolvedValueOnce({
            status: 200,
            ok: true,
            headers: new Headers(),
            json: async () => ({ data: { environmentDeployById: slowDeploy } }),
        })
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("asks for the stage history and prints where the time went", async () => {
        expect(await runCli(["node", "spaceboy", "deploys", "--project", "prj_1", "--deploy", "edp_1"])).toBe(0)
        const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body) as { query: string }
        expect(body.query).toContain("stageHistory { stage at steps { name ms } }")
        expect(stderrLines.join("")).toContain("Stage times: STARTING 4s, CLONING 1m26s")
    })

    it("--json carries stageTimings", async () => {
        expect(await runCli(["node", "spaceboy", "--json", "deploys", "--project", "prj_1", "--deploy", "edp_1"])).toBe(0)
        const output = JSON.parse(stdoutLines.join("")) as { stageTimings: { stage: string; seconds: number }[] }
        expect(output.stageTimings).toContainEqual({ stage: "DEPLOYING_BACKEND", seconds: 403 })
    })
})
