import { describe, expect, it } from "vitest"
import { describePipeline } from "../src/commands/deploy.js"
import { logLine } from "../src/commands/logs.js"

describe("deploy pipeline wording", () => {
    it("says what a non-full backend leg did, and nothing for the paths other lines cover", () => {
        expect(describePipeline("partial-backend")).toMatch(/only the functions whose code changed were rebuilt/)
        expect(describePipeline("config-only")).toMatch(/applied to the running functions without a rebuild/)
        expect(describePipeline("no-backend-change")).toMatch(/unchanged/)
        for (const quiet of ["full", "frontend-only", "client-only", null, undefined, "something-newer"]) {
            expect(describePipeline(quiet)).toBeUndefined()
        }
    })
})

describe("log lines", () => {
    it("never prints an empty message", () => {
        const entry = { timestamp: "2026-12-01T10:00:00Z", severity: "INFO", serviceName: "api", message: "  " }
        expect(logLine(entry)).toBe("2026-12-01T10:00:00Z  INFO     api  (no message in this log entry)")
        expect(logLine({ ...entry, message: "tick" })).toBe("2026-12-01T10:00:00Z  INFO     api  tick")
    })
})
