import { describe, expect, it } from "vitest"
import { resolveActionKind } from "../src/commands/actions.js"

// The catalog subset that exercises every resolution path, including the
// FOUNDATION_PLAN ambiguity (two kinds share the substring).
const kinds = [
    "START_FOUNDATION_PLAN",
    "APPEND_FOUNDATION_PLAN_STEPS",
    "RELAY_WORKSPACE_TASK",
    "CANCEL_TASK",
    "TOP_UP",
]

describe("resolveActionKind", () => {
    it("accepts the exact kind in any case or separator style", () => {
        expect(resolveActionKind("START_FOUNDATION_PLAN", kinds)).toBe("START_FOUNDATION_PLAN")
        expect(resolveActionKind("start_foundation_plan", kinds)).toBe("START_FOUNDATION_PLAN")
        expect(resolveActionKind("start-foundation-plan", kinds)).toBe("START_FOUNDATION_PLAN")
        expect(resolveActionKind("  top_up ", kinds)).toBe("TOP_UP")
    })

    it("strips the agent tool-style propose_ prefix", () => {
        expect(resolveActionKind("propose_start_foundation_plan", kinds)).toBe(
            "START_FOUNDATION_PLAN",
        )
        expect(resolveActionKind("PROPOSE_CANCEL_TASK", kinds)).toBe("CANCEL_TASK")
    })

    it("resolves propose_foundation_plan to the start action via the alias pin", () => {
        expect(resolveActionKind("propose_foundation_plan", kinds)).toBe("START_FOUNDATION_PLAN")
        expect(resolveActionKind("foundation_plan", kinds)).toBe("START_FOUNDATION_PLAN")
        expect(resolveActionKind("create_foundation_plan", kinds)).toBe("START_FOUNDATION_PLAN")
    })

    it("resolves a unique substring but never an ambiguous one", () => {
        expect(resolveActionKind("workspace_task", kinds)).toBe("RELAY_WORKSPACE_TASK")
        // "TASK" hits RELAY_WORKSPACE_TASK and CANCEL_TASK: must not guess.
        expect(resolveActionKind("task", kinds)).toBeUndefined()
    })

    it("returns undefined for names nothing resolves", () => {
        expect(resolveActionKind("launch_rockets", kinds)).toBeUndefined()
        expect(resolveActionKind("", kinds)).toBeUndefined()
    })
})
