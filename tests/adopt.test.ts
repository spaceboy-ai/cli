import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { apiRequestTimeouts, resetVersionWarningForTests } from "../src/client.js"
import { adoptionPolling, packSource, uploadRetryDelaysMs } from "../src/commands/adopt.js"
import { deployPolling } from "../src/commands/deploy.js"
import { mergedButDeployUnknown } from "../src/commands/push.js"
import { CliError, TransientApiError } from "../src/errors.js"
import { runCli } from "../src/program.js"

// These tests shell out to git/tar; on a loaded CI runner that is wall-clock bound, so
// the default 5 s per-test timeout is too tight. Bound them generously instead.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let configDir: string
let sourceDir: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: async () => ({ data, errors }),
    })
}

function mockUpload(): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
}

function report(verdict: "CLEAN" | "NEEDS_ACKNOWLEDGEMENT" | "BLOCKED", findings: object[] = []) {
    return {
        verdict,
        digest: "d".repeat(64),
        fileCount: 3,
        totalBytes: 2048,
        symlinkCount: 1,
        executableCount: 1,
        kernelContractVersion: 8,
        templateKernelContractVersion: 8,
        templateRef: "0123456789abcdef",
        ruleCounts: [{ rule: "kernel.refresh_drift", count: 1 }],
        findings,
        findingsTruncated: false,
        kernelDriftPaths: ["firebase/functions/src/Services/Identity/UserService.ts"],
        templateModifiedPaths: ["web/app/src/App.tsx"],
        templateDeletedPaths: [],
    }
}

function adoption(status: string, reportValue: object | null, extra: object = {}) {
    return {
        id: "rad_1",
        projectId: "prj_1",
        status,
        sourceLabel: "product@abc12345",
        kernelBaseRef: null,
        archiveByteSize: 100,
        archiveSha256: "a".repeat(64),
        templateRef: "0123456789abcdef",
        report: reportValue,
        branch: null,
        commitSha: null,
        prNumber: null,
        prUrl: null,
        failureReason: null,
        createdTime: "2026-11-22T00:00:00Z",
        ...extra,
    }
}

function requestBody(callIndex: number): { query: string; variables: { input: Record<string, unknown> } } {
    const init = fetchMock.mock.calls[callIndex]?.[1] as { body: string }
    return JSON.parse(init.body) as { query: string; variables: { input: Record<string, unknown> } }
}

const warningFinding = {
    severity: "WARNING",
    rule: "secret.generic-api-key",
    path: "test/OrdersTest.ts",
    line: 3,
    message: "A possible secret (the value is not shown).",
}

describe("spaceboy projects adopt", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        adoptionPolling.intervalMs = 0
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-adopt-test-"))
        sourceDir = mkdtempSync(join(tmpdir(), "spaceboy-adopt-source-"))
        const git = (...args: string[]) => execFileSync("git", args, { cwd: sourceDir, stdio: "ignore" })
        git("init", "-q")
        writeFileSync(join(sourceDir, "kernel-contract.json"), "{}\n")
        writeFileSync(join(sourceDir, "README.md"), "# Product\n")
        writeFileSync(join(sourceDir, ".gitignore"), ".env\n")
        git("add", "-A")
        git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "init")
        // Ignored, never committed: must never be packed.
        writeFileSync(join(sourceDir, ".env"), "SECRET=not-for-the-archive\n")
        process.env["REPOBOT_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["REPOBOT_API_KEY"] = "rbk_test_token"
        process.env["REPOBOT_API_URL"] = "https://api.test/graphql"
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
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(configDir, { recursive: true, force: true })
        rmSync(sourceDir, { recursive: true, force: true })
        delete process.env["REPOBOT_CONFIG_PATH"]
        delete process.env["REPOBOT_API_KEY"]
        delete process.env["REPOBOT_API_URL"]
    })

    it("packs tracked files from HEAD only (ignored files never ride along)", () => {
        const packed = packSource(sourceDir)
        try {
            const listing = execFileSync("tar", ["-tzf", packed.path], { encoding: "utf8" }).split("\n").filter(Boolean)
            expect(listing.sort()).toEqual([".gitignore", "README.md", "kernel-contract.json"])
            expect(packed.sha256).toMatch(/^[0-9a-f]{64}$/)
            expect(packed.label).toMatch(/@[0-9a-f]{8}$/)
        } finally {
            packed.cleanup()
        }
    })

    it("--dry-run uploads, prints the preflight report as one JSON value, and writes nothing", async () => {
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up?signed", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
        mockUpload()
        mockGraphql({ submitRepoAdoption: adoption("VALIDATING", null) })
        mockGraphql({ repoAdoption: adoption("AWAITING_CONFIRMATION", report("CLEAN")) })

        const exitCode = await run(["--json", "projects", "adopt", "--project", "prj_1", "--source", sourceDir, "--dry-run"])

        expect(exitCode).toBe(0)
        const printed = JSON.parse(stdoutLines.join("")) as { status: string; report: { verdict: string } }
        expect(printed.status).toBe("AWAITING_CONFIRMATION")
        expect(printed.report.verdict).toBe("CLEAN")
        const create = requestBody(0)
        expect(create.variables.input["fields"]).toMatchObject({ projectId: "prj_1" })
        const fields = create.variables.input["fields"] as { archiveSha256: string; archiveByteSize: number }
        expect(fields.archiveSha256).toMatch(/^[0-9a-f]{64}$/)
        expect(fields.archiveByteSize).toBeGreaterThan(0)
        const [uploadUrl, uploadInit] = fetchMock.mock.calls[1] as [string, { method: string; headers: Record<string, string> }]
        expect(uploadUrl).toBe("https://storage.test/up?signed")
        expect(uploadInit.method).toBe("PUT")
        expect(uploadInit.headers["Content-Type"]).toBe("application/gzip")
        // No confirm call: four requests in total.
        expect(fetchMock).toHaveBeenCalledTimes(4)
        const bodies = fetchMock.mock.calls.map((call) => String((call[1] as { body?: unknown }).body ?? ""))
        expect(bodies.some((body) => body.includes("confirmRepoAdoption"))).toBe(false)
    })

    describe("when a status read stalls", () => {
        const savedAdoption = { ...adoptionPolling }
        const savedDeploy = { ...deployPolling }
        const savedTimeouts = { ...apiRequestTimeouts }

        beforeEach(() => {
            apiRequestTimeouts.statusMs = 20
            deployPolling.intervalMs = 0
            deployPolling.maxBackoffMs = 0
        })

        afterEach(() => {
            Object.assign(adoptionPolling, savedAdoption, { intervalMs: 0 })
            Object.assign(deployPolling, savedDeploy)
            Object.assign(apiRequestTimeouts, savedTimeouts)
        })

        /** A read on a connection that died silently: no answer until the CLI's own deadline aborts it. */
        function mockStalledRead(): void {
            fetchMock.mockImplementationOnce(
                (_url: string, init: { signal?: AbortSignal }) =>
                    new Promise((_resolve, reject) => {
                        init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
                    }),
            )
        }

        it("gives up on the stalled read after its deadline and polls again, instead of hanging", async () => {
            mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
            mockUpload()
            mockGraphql({ submitRepoAdoption: adoption("VALIDATING", null) })
            mockStalledRead()
            mockGraphql({ repoAdoption: adoption("AWAITING_CONFIRMATION", report("CLEAN")) })

            const exitCode = await run(["--json", "projects", "adopt", "--project", "prj_1", "--source", sourceDir, "--dry-run"])

            expect(exitCode).toBe(0)
            expect((JSON.parse(stdoutLines.join("")) as { status: string }).status).toBe("AWAITING_CONFIRMATION")
            expect(fetchMock).toHaveBeenCalledTimes(5)
            const stalledInit = fetchMock.mock.calls[3]?.[1] as { signal?: AbortSignal }
            expect(stalledInit.signal).toBeInstanceOf(AbortSignal)
            const errors = stderrLines.join("")
            expect(errors).toContain("did not answer within")
            expect(errors).toContain("the API is answering again")
        })

        it("after the outage window, stops with the adoption id and the command that resumes it", async () => {
            adoptionPolling.outageMinutes = 0
            mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
            mockUpload()
            mockGraphql({ submitRepoAdoption: adoption("VALIDATING", null) })
            // Every read after the submit fails until the window closes.
            fetchMock.mockRejectedValue(new TypeError("fetch failed"))

            const exitCode = await run(["--json", "projects", "adopt", "--project", "prj_1", "--source", sourceDir, "--dry-run"])

            expect(exitCode).toBe(1)
            const printed = JSON.parse(stdoutLines.join("")) as { error: { message: string; action: { kind: string; value: string } } }
            expect(printed.error.message).toContain("Its last known status was VALIDATING; it carries on on the server")
            expect(printed.error.action).toEqual({ kind: "run_command", value: "spaceboy projects adoption show rad_1" })
        })
    })

    it("a push whose deploy request got no answer after the merge says the code is merged and how to check", () => {
        const merged = adoption("ACCEPTED", report("CLEAN"), { commitSha: "c0ffee" }) as Parameters<typeof mergedButDeployUnknown>[2]
        const error = mergedButDeployUnknown(new TransientApiError("Could not reach the Spaceboy API at x: fetch failed"), "prj_1", merged)
        expect(error).toBeInstanceOf(CliError)
        expect((error as CliError).message).toContain("Merged into main (c0ffee), but the deploy request got no answer")
        expect((error as CliError).message).toContain("if none did, run: spaceboy deploy --project prj_1")
        const refusal = new CliError("refused")
        expect(mergedButDeployUnknown(refusal, "prj_1", merged)).toBe(refusal)
    })

    it("prints the human report with drift lists and dry-run next steps", async () => {
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
        mockUpload()
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION", report("NEEDS_ACKNOWLEDGEMENT", [warningFinding])) })

        const exitCode = await run(["projects", "adopt", "--project", "prj_1", "--source", sourceDir, "--dry-run"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("Preflight verdict: NEEDS_ACKNOWLEDGEMENT")
        expect(output).toContain("secret.generic-api-key  test/OrdersTest.ts:3")
        expect(output).toContain("Kernel files a later kernel refresh will touch (1):")
        expect(output).toContain("firebase/functions/src/Services/Identity/UserService.ts")
        expect(output).toContain("web/app/src/App.tsx")
        expect(output).toContain(`spaceboy projects adoption confirm rad_1 --acknowledge ${"d".repeat(64)}`)
    })

    it("retries a failed archive upload, then refuses a non-retryable status without retrying", async () => {
        const savedDelays = [...uploadRetryDelaysMs]
        uploadRetryDelaysMs.splice(0, uploadRetryDelaysMs.length, 0, 0, 0)
        try {
            mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
            fetchMock.mockRejectedValueOnce(new Error("socket hang up"))
            fetchMock.mockResolvedValueOnce({ ok: false, status: 503 })
            mockUpload()
            mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION", report("CLEAN")) })

            const exitCode = await run(["projects", "adopt", "--project", "prj_1", "--source", sourceDir, "--dry-run"])

            expect(exitCode).toBe(0)
            const putCalls = fetchMock.mock.calls.filter((call) => (call[1] as { method?: string }).method === "PUT")
            expect(putCalls).toHaveLength(3)
            expect(stderrLines.join("")).toContain("Archive upload attempt 1 failed (socket hang up)")

            fetchMock.mockReset()
            mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
            fetchMock.mockResolvedValueOnce({ ok: false, status: 403 })

            const refused = await run(["projects", "adopt", "--project", "prj_1", "--source", sourceDir, "--dry-run"])

            expect(refused).toBe(1)
            expect(fetchMock).toHaveBeenCalledTimes(2)
            expect(stderrLines.join("")).toContain("Archive upload failed with HTTP 403.")
        } finally {
            uploadRetryDelaysMs.splice(0, uploadRetryDelaysMs.length, ...savedDelays)
        }
    })

    it("exits 1 on a blocked preflight, with the report in the --json error details", async () => {
        const blocked = report("BLOCKED", [{ severity: "BLOCKING", rule: "symlink.escapes_tree", path: "docs/escape", line: null, message: "The symlink points outside the tree." }])
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
        mockUpload()
        mockGraphql({ submitRepoAdoption: adoption("BLOCKED", blocked) })

        const exitCode = await run(["--json", "projects", "adopt", "--project", "prj_1", "--source", sourceDir])

        expect(exitCode).toBe(1)
        const printed = JSON.parse(stdoutLines.join("")) as { error: { exitCode: number; details: { report: { verdict: string } } } }
        expect(printed.error.exitCode).toBe(1)
        expect(printed.error.details.report.verdict).toBe("BLOCKED")
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it("refuses to confirm warnings without the digest, naming the command to run", async () => {
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
        mockUpload()
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION", report("NEEDS_ACKNOWLEDGEMENT", [warningFinding])) })

        const exitCode = await run(["--json", "projects", "adopt", "--project", "prj_1", "--source", sourceDir])

        expect(exitCode).toBe(1)
        const printed = JSON.parse(stdoutLines.join("")) as { error: { action: { kind: string; value: string } } }
        expect(printed.error.action).toEqual({
            kind: "run_command",
            value: `spaceboy projects adoption confirm rad_1 --acknowledge ${"d".repeat(64)}`,
        })
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it("confirms with --acknowledge and follows the write to the pull request", async () => {
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD", null) } })
        mockUpload()
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION", report("NEEDS_ACKNOWLEDGEMENT", [warningFinding])) })
        mockGraphql({ confirmRepoAdoption: adoption("WRITING", report("NEEDS_ACKNOWLEDGEMENT", [warningFinding])) })
        mockGraphql({
            repoAdoption: adoption("AWAITING_REVIEW", report("NEEDS_ACKNOWLEDGEMENT", [warningFinding]), {
                prUrl: "https://github.test/pr/1",
                branch: "adopt/rad_1",
                commitSha: "c0ffee",
            }),
        })

        const exitCode = await run(["projects", "adopt", "--project", "prj_1", "--source", sourceDir, "--acknowledge", "d".repeat(64)])

        expect(exitCode).toBe(0)
        expect(requestBody(3).variables.input).toEqual({ adoptionId: "rad_1", acknowledgedReportDigest: "d".repeat(64) })
        expect(stdoutLines.join("")).toContain("Pull request: https://github.test/pr/1 (branch adopt/rad_1, commit c0ffee)")
    })

    it("maps PERMISSION_DENIED to exit 4", async () => {
        mockGraphql(null, [{ message: "Repository adoption is not enabled for this organization.", extensions: { code: "PERMISSION_DENIED" } }])

        const exitCode = await run(["--json", "projects", "adopt", "--project", "prj_1", "--source", sourceDir])

        expect(exitCode).toBe(4)
        expect(stdoutLines.join("")).toContain("not enabled for this organization")
    })

    it("exits 2 for a source that is neither a git checkout nor an archive", async () => {
        const plainDir = mkdtempSync(join(tmpdir(), "spaceboy-adopt-plain-"))
        try {
            const exitCode = await run(["projects", "adopt", "--project", "prj_1", "--source", plainDir])
            expect(exitCode).toBe(2)
            expect(fetchMock).not.toHaveBeenCalled()
        } finally {
            rmSync(plainDir, { recursive: true, force: true })
        }
        expect(await run(["projects", "adopt", "--project", "prj_1"])).toBe(2)
    })

    it("adoption accept prints the new status", async () => {
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", null, { prUrl: "https://github.test/pr/1" }) })
        const exitCode = await run(["projects", "adoption", "accept", "rad_1"])
        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("rad_1: ACCEPTED (https://github.test/pr/1)")
    })
})
