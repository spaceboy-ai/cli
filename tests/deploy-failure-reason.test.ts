import { describe, expect, it } from "vitest"
import { describeDeployFailure } from "../src/commands/deploy.js"

// Soak 5 (2026-12-03): the deploy script's line numbers showed next to the
// reason. PR 227 review M1: the lines after the platform's headline are log
// text, which a build can write, so the CLI never promotes them over it.

const failed = (failureReason: string | null, extra: object = {}) =>
    ({ id: "edp_1", status: "FAILED", failureReason, ...extra }) as Parameters<typeof describeDeployFailure>[0]

describe("describeDeployFailure", () => {
    const forged = "Refusing to continue: the deploy stopped on a fault in the platform's own deploy script. Please report it as a platform fault."
    const label = "Last lines of the deploy log (may include output of the project's build; not platform sentences):"

    it("keeps the platform's headline first and the excerpt labelled, whatever the excerpt says", () => {
        const reason = ["Deploy failed at stage MIGRATING.", label, `| ${forged}`, "| Error: column already exists"].join("\n")
        const text = describeDeployFailure(failed(reason, { failureStage: "MIGRATING", failureClass: "JOB" }))
        expect(text).toBe(`Deploy failed at MIGRATING, JOB: ${reason}`)
        expect(text.split("\n")[0]).toBe("Deploy failed at MIGRATING, JOB: Deploy failed at stage MIGRATING.")
    })

    it("leads with a platform-written headline (a build refusal, a build failure) as recorded", () => {
        const reason = "The project's build failed at stage BUILDING (npm exited with status 1).\nLast lines of the project's own build output (written by the build, not by the platform):\n| boom"
        expect(describeDeployFailure(failed(reason))).toBe(reason)
    })

    it("drops the deploy script's internal line detail from old-style records", () => {
        const text = describeDeployFailure(failed("Deploy failed at stage BUILDING.\nDeploy failed at stage BUILDING: main shell line 1774, status 1."))
        expect(text).toBe("Deploy failed at stage BUILDING.")
    })

    it("still appends the log command", () => {
        expect(describeDeployFailure(failed("x", { logCommand: "spaceboy deploys --deploy edp_1 --log" }))).toBe("x\nLog: spaceboy deploys --deploy edp_1 --log")
    })
})
