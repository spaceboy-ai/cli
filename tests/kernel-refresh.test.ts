import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"

/**
 * `spaceboy kernel refresh` lands a conflict-free refresh mechanically
 * (ensureKernelCurrent) and dispatches the workspace agent only when local
 * drift needs judgment: an organization without a workspace agent key can
 * still refresh a pristine kernel.
 */
let configDir: string
let stdoutLines: string[]
const fetchMock = vi.fn()

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, headers: new Headers(), json: async () => ({ data }) })
}

function queryOf(callIndex: number): string {
    return (JSON.parse(fetchMock.mock.calls[callIndex]![1].body as string) as { query: string }).query
}

describe("kernel refresh", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-test-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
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

    it("lands a pristine refresh mechanically and dispatches no agent task", async () => {
        mockGraphql({ ensureKernelCurrent: { state: "AUTO_MERGED", toKernelRef: "rt-1e7b31136abc", conflictPaths: [], mergedFileCount: 23 } })
        const exitCode = await runCli(["node", "spaceboy", "kernel", "refresh", "prj_1"])
        expect(exitCode).toBe(0)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(queryOf(0)).toContain("ensureKernelCurrent")
        expect(stdoutLines.join("")).toContain("23 files merged (no agent needed)")
    })

    it("dispatches the agent task only when drift needs judgment", async () => {
        mockGraphql({ ensureKernelCurrent: { state: "NEEDS_AGENT", toKernelRef: "rt-1e7b31136abc", conflictPaths: ["web/design-system/x.ts"], mergedFileCount: 0 } })
        mockGraphql({
            requestKernelRefresh: {
                task: { id: "tsk_1", label: "Kernel refresh", status: "QUEUED" },
                branch: "kernel-refresh/rt-1e7b31136",
                replacedCount: 1,
                addedCount: 0,
                removedCount: 0,
                conflictPaths: ["web/design-system/x.ts"],
                fromKernelRef: "rt-84373e042abc",
                toKernelRef: "rt-1e7b31136abc",
            },
        })
        const exitCode = await runCli(["node", "spaceboy", "kernel", "refresh", "prj_1"])
        expect(exitCode).toBe(0)
        expect(queryOf(1)).toContain("requestKernelRefresh")
        expect(stdoutLines.join("")).toContain("task tsk_1")
    })

    it("says so when the kernel is already current", async () => {
        mockGraphql({ ensureKernelCurrent: { state: "CURRENT", toKernelRef: null, conflictPaths: [], mergedFileCount: 0 } })
        expect(await runCli(["node", "spaceboy", "kernel", "refresh", "prj_1"])).toBe(0)
        expect(stdoutLines.join("")).toContain("already current")
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })
})
