import { fetchAnsweringAdmission } from "./admissionCheck.js"
import { execFileSync } from "node:child_process"
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { adoptionPolling } from "../src/commands/adopt.js"
import { SECRET_LOCATION_LIMIT, warningSummary } from "../src/commands/push.js"
import { runCli } from "../src/program.js"
import { writeProjectLink } from "../src/projectLink.js"
import { findUnshippedLocalWork } from "../src/unshipped.js"

// These tests shell out to git/tar; on a loaded CI runner that is wall-clock bound, so
// the default 5 s per-test timeout is too tight. Bound them generously instead.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const savedPolling = { ...adoptionPolling }

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data, errors }) })
}

function body(callIndex: number): { query: string; variables: { input: Record<string, unknown> } } {
    return JSON.parse((fetchMock.mock.calls[callIndex]![1] as { body: string }).body)
}

const gitIdentity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"]

function adoption(status: string, extra: object = {}) {
    return {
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
        createdTime: "2026-11-25T00:00:00Z",
        ...extra,
    }
}

/** A preflighted adoption whose report needs acknowledging (12 secret-like strings, one binary). */
function warnedAdoption() {
    const warned = adoption("AWAITING_CONFIRMATION")
    warned.report.verdict = "NEEDS_ACKNOWLEDGEMENT"
    warned.report.ruleCounts = [
        { rule: "secret.generic-api-key", count: 12 },
        { rule: "content.binary_executable", count: 1 },
        { rule: "tree.template_stamp_written", count: 1 },
    ] as never
    warned.report.findings = [
        { severity: "WARNING", rule: "secret.generic-api-key", path: "a.ts", line: 1, message: "A possible secret (value Zq8v…J6 (24 chars), redacted); CI will flag it." },
        { severity: "WARNING", rule: "content.binary_executable", path: "bin/x", line: null, message: "Compiled executable" },
        { severity: "INFO", rule: "tree.template_stamp_written", path: null, line: null, message: "Stamp" },
    ] as never
    return warned
}

const succeededDeploy = {
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_dev",
    environmentName: "Dev",
    environmentMode: "DEVELOPMENT",
    status: "SUCCEEDED",
    stage: null,
    resultUrl: "https://notes.dev-sites.spaceboy.ai",
    failureReason: null,
    createdTime: "2026-11-25T00:00:00Z",
    finishedAt: "2026-11-25T00:05:00Z",
}

const infrastructure = {
    environmentInfrastructure: {
        id: "efi_1",
        environmentId: "env_dev",
        status: "READY",
        deploySlug: "notes-dev",
        hostingUrl: "https://notes.dev-sites.spaceboy.ai",
        graphqlUrl: "https://us-central1-proj.cloudfunctions.net/notesdev__graphql__request__api",
        failureReason: null,
    },
}

describe("init, push, projects delete", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-init-test-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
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
        Object.assign(adoptionPolling, savedPolling)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("init extracts the project's tarball into an empty folder as a linked git checkout", async () => {
        const archiveRoot = join(scratch, "archive")
        mkdirSync(join(archiveRoot, "owner-repo-abc1234", "firebase"), { recursive: true })
        writeFileSync(join(archiveRoot, "owner-repo-abc1234", "AGENTS.md"), "# Agents\n")
        writeFileSync(join(archiveRoot, "owner-repo-abc1234", "firebase", "index.ts"), "export {}\n")
        const tarball = join(scratch, "repo.tar.gz")
        execFileSync("tar", ["-czf", tarball, "-C", archiveRoot, "owner-repo-abc1234"])
        mockGraphql({
            createProjectSourceDownload: { url: "https://codeload.test/x", ref: "main", expiresAt: "2026-11-25T00:05:00Z" },
        })
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(createReadStream(tarball)) })
        const target = join(scratch, "app")

        const exitCode = await run(["--json", "init", "--project", "prj_1", "--dir", target])

        expect(exitCode).toBe(0)
        expect(body(0).variables.input).toEqual({ projectId: "prj_1" })
        expect(fetchMock.mock.calls[1]![0]).toBe("https://codeload.test/x")
        expect(readFileSync(join(target, "AGENTS.md"), "utf8")).toBe("# Agents\n")
        expect(existsSync(join(target, "firebase", "index.ts"))).toBe(true)
        expect(JSON.parse(readFileSync(join(target, ".spaceboy", "project.json"), "utf8"))).toEqual({ projectId: "prj_1" })
        const tracked = execFileSync("git", ["-C", target, "ls-files"], { encoding: "utf8" })
        expect(tracked).toContain("AGENTS.md")
        expect(tracked).not.toContain(".spaceboy")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.commit).toMatch(/^[0-9a-f]{40}$/)
        // Next steps are this checkout's own: no package.json here, so no install or run step.
        expect(output.nextSteps).toEqual(
            expect.arrayContaining([
                expect.stringContaining("Read AGENTS.md"),
                expect.stringContaining("spaceboy push"),
                "spaceboy deploy --project prj_1 --target production   # when development looks right",
            ]),
        )
        expect(output.nextSteps.join("\n")).not.toContain("install")
        // A download into an empty folder records its tree: kernel upgrade's verifiable base.
        const tree = execFileSync("git", ["-C", target, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim()
        expect(execFileSync("git", ["-C", target, "log", "-1", "--format=%B"], { encoding: "utf8" })).toContain(`Spaceboy-Starter-Tree: ${tree}`)
    })

    it("init's next steps name the package manager and local-run script the checkout defines", async () => {
        const archiveRoot = join(scratch, "archive")
        const root = join(archiveRoot, "owner-repo-abc1234")
        mkdirSync(root, { recursive: true })
        writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }))
        writeFileSync(join(root, "pnpm-lock.yaml"), "")
        const tarball = join(scratch, "repo2.tar.gz")
        execFileSync("tar", ["-czf", tarball, "-C", archiveRoot, "owner-repo-abc1234"])
        mockGraphql({
            createProjectSourceDownload: { url: "https://codeload.test/x", ref: "main", expiresAt: "2026-11-25T00:05:00Z" },
        })
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(createReadStream(tarball)) })

        const exitCode = await run(["--json", "init", "--project", "prj_1", "--dir", join(scratch, "app2")])

        expect(exitCode).toBe(0)
        const steps: string[] = JSON.parse(stdoutLines.join("")).nextSteps
        expect(steps).toContain("pnpm install")
        expect(steps.some((step) => step.startsWith("pnpm run dev "))).toBe(true)
        expect(steps.join("\n")).not.toContain("dev:up")
    })

    it("init refuses a non-empty folder without calling the API", async () => {
        const target = join(scratch, "busy")
        mkdirSync(target)
        writeFileSync(join(target, "notes.txt"), "x")

        const exitCode = await run(["init", "--project", "prj_1", "--dir", target])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("push runs preflight, commit, merge and a development deploy, then prints the URLs", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
        mkdirSync(join(repo, ".spaceboy"))
        writeFileSync(join(repo, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))
        execFileSync("git", ["-C", repo, "status"]) // sanity

        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW", { prUrl: "https://github.test/pr/1" }) })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
        mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
        mockGraphql({ environmentDeployById: succeededDeploy })
        mockGraphql(infrastructure)

        // The untracked link folder alone is not "uncommitted work".
        const exitCode = await run(["push", "--source", repo])

        expect(exitCode).toBe(0)
        const queries = fetchMock.mock.calls.map((call) => String((call[1] as { body?: string }).body ?? ""))
        expect(queries.some((query) => query.includes("acceptRepoAdoption"))).toBe(true)
        const deployRequest = queries.find((query) => query.includes("userDidRequestEnvironmentDeploy"))!
        expect(JSON.parse(deployRequest).variables.input).toMatchObject({ projectId: "prj_1", target: "DEVELOPMENT" })
        const stdout = stdoutLines.join("")
        expect(stdout).toContain("https://us-central1-proj.cloudfunctions.net/notesdev__<export name>")
        expect(stderrLines.join("")).toContain("Live: https://notes.dev-sites.spaceboy.ai")
        expect(stderrLines.join("")).not.toContain("UNCOMMITTED")
    })

    it("push stops on uncommitted changes before uploading anything, with a block that names the files", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
        mkdirSync(join(repo, ".spaceboy"))
        writeFileSync(join(repo, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))
        writeFileSync(join(repo, "README.md"), "edited\n")
        writeFileSync(join(repo, "new-page.tsx"), "export {}\n")

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(1)
        expect(fetchMock).not.toHaveBeenCalled()
        const stderr = stderrLines.join("")
        expect(stderr).toContain("STOPPED: 2 UNCOMMITTED CHANGE(S) WOULD NOT BE PUSHED")
        expect(stderr).toContain("README.md")
        expect(stderr).toContain("new-page.tsx")
        expect(stderr).not.toContain(".spaceboy")
        const error = JSON.parse(stdoutLines.join("")).error
        expect(error.code).toBe("UNCOMMITTED_CHANGES")
        expect(error.details).toMatchObject({ uncommittedChanges: 2, pushAnyway: `spaceboy push --source ${repo} --allow-dirty` })
    })

    for (const flag of ["--allow-dirty", "--yes"]) {
        it(`push ${flag} goes ahead with the last commit and still prints the warning block`, async () => {
            const repo = join(scratch, "app")
            mkdirSync(repo)
            execFileSync("git", ["-C", repo, "init", "--quiet"])
            writeFileSync(join(repo, "README.md"), "hi\n")
            execFileSync("git", ["-C", repo, "add", "-A"])
            execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
            mkdirSync(join(repo, ".spaceboy"))
            writeFileSync(join(repo, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))
            writeFileSync(join(repo, "README.md"), "edited\n")
            mockGraphql({ repoAdoptions: [] })
            mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
            fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
            mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
            mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW", { prUrl: "https://github.test/pr/1" }) })
            mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
            mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
            mockGraphql({ environmentDeployById: succeededDeploy })
            mockGraphql(infrastructure)

            const exitCode = await run(["push", "--source", repo, flag])

            expect(exitCode).toBe(0)
            expect(stderrLines.join("")).toContain("WARNING: 1 UNCOMMITTED CHANGE(S) ARE NOT IN THIS PUSH")
        })
    }

    it("push stops before merging when the preflight has warnings, naming the command to accept them", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
        const warned = warnedAdoption()
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: warned })
        mockGraphql({ cancelRepoAdoption: { ...warned, status: "CANCELLED" } })

        const exitCode = await run(["--json", "push", "--project", "prj_1", "--source", repo])

        expect(exitCode).toBe(1)
        const output = JSON.parse(stdoutLines.join(""))
        // The suggested command repeats this run's flags, so it works as printed.
        const again = `spaceboy push --project prj_1 --source ${repo} --acknowledge ${"d".repeat(64)}`
        expect(output.error.action).toEqual({ kind: "run_command", value: again })
        expect(output.error.message).toContain("adoption rad_1 cancelled")
        const queries = fetchMock.mock.calls.map((call) => String((call[1] as { body?: string }).body ?? ""))
        expect(queries.some((query) => query.includes("confirmRepoAdoption"))).toBe(false)
        // Its own unconfirmed adoption is released, or the suggested command would be refused.
        const cancel = queries.find((query) => query.includes("cancelRepoAdoption"))!
        expect(JSON.parse(cancel).variables.input).toEqual({ adoptionId: "rad_1" })
    })

    it("push refused for an older kernel contract names the exact upgrade command", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
        const blocked = adoption("BLOCKED")
        blocked.report.verdict = "BLOCKED"
        blocked.report.kernelContractVersion = 8
        blocked.report.templateKernelContractVersion = 9
        blocked.report.findings = [
            {
                severity: "BLOCKING",
                rule: "kernel.contract_version_unsupported",
                path: "kernel-contract.json",
                line: null,
                message: "Kernel contract v8 is older than the project's starter (v9).",
            },
        ] as never
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: blocked })

        const exitCode = await run(["--json", "push", "--project", "prj_1", "--source", repo])

        expect(exitCode).toBe(1)
        const output = JSON.parse(stdoutLines.join(""))
        const upgrade = `spaceboy kernel upgrade --project prj_1 --source ${repo}`
        expect(output.error.action).toEqual({ kind: "run_command", value: upgrade })
        expect(output.error.message).toContain("kernel contract v8 vs v9")
        expect(output.error.message).toContain(upgrade)
    })

    it("push --acknowledge with the printed digest goes through after a warnings stop", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
        const warned = warnedAdoption()
        mockGraphql({ repoAdoptions: [{ ...warned, status: "CANCELLED" }] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: warned })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW", { prUrl: "https://github.test/pr/1" }) })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })

        const exitCode = await run([
            "push", "--project", "prj_1", "--source", repo, "--no-deploy", "--acknowledge", "d".repeat(64),
        ])

        expect(exitCode).toBe(0)
        const queries = fetchMock.mock.calls.map((call) => String((call[1] as { body?: string }).body ?? ""))
        const confirm = queries.find((query) => query.includes("confirmRepoAdoption"))!
        expect(JSON.parse(confirm).variables.input).toMatchObject({ adoptionId: "rad_1", acknowledgedReportDigest: "d".repeat(64) })
        expect(queries.some((query) => query.includes("cancelRepoAdoption"))).toBe(false)
    })

    describe("remembered acknowledgements", () => {
        const secret = (path: string, excerpt: string) => ({
            severity: "WARNING", rule: "secret.generic-api-key", path, line: 1,
            message: `A possible secret (${excerpt}, redacted); CI will flag it.`,
        })
        const long = "value Zq8v…J6 (24 chars)"
        function warnedRepo(): string {
            const repo = join(scratch, "app")
            mkdirSync(repo)
            execFileSync("git", ["-C", repo, "init", "--quiet"])
            writeFileSync(join(repo, "README.md"), "hi\n")
            execFileSync("git", ["-C", repo, "add", "-A"])
            execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
            return repo
        }
        function withFindings(findings: object[], digest = "d".repeat(64)) {
            const warned = warnedAdoption()
            warned.report.verdict = "NEEDS_ACKNOWLEDGEMENT"
            warned.report.findings = findings as never
            warned.report.digest = digest
            return warned
        }
        function mockPreflight(warned: ReturnType<typeof warnedAdoption>): void {
            mockGraphql({ repoAdoptions: [] })
            mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
            fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
            mockGraphql({ submitRepoAdoption: warned })
        }
        function mockMerge(): void {
            mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW", { prUrl: "https://github.test/pr/1" }) })
            mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
        }
        async function acknowledgeFirst(repo: string, findings: object[]): Promise<void> {
            mockPreflight(withFindings(findings))
            mockMerge()
            expect(await run(["push", "--project", "prj_1", "--source", repo, "--no-deploy", "--acknowledge", "d".repeat(64)])).toBe(0)
        }
        async function pushAgain(repo: string, findings: object[], passes = false): Promise<number> {
            mockPreflight(withFindings(findings, "e".repeat(64)))
            if (passes) {
                mockMerge()
            } else {
                mockGraphql({ cancelRepoAdoption: { ...adoption("CANCELLED") } })
            }
            stdoutLines.length = 0
            return run(["--json", "push", "--project", "prj_1", "--source", repo, "--no-deploy"])
        }

        it("passes an unchanged remembered secret finding, with the count in the JSON, state outside the project", async () => {
            const repo = warnedRepo()
            await acknowledgeFirst(repo, [secret("a.ts", long)])
            expect(existsSync(join(repo, ".spaceboy", "acknowledged.json"))).toBe(false)
            expect(existsSync(join(scratch, "acknowledged", "prj_1.json"))).toBe(true)
            expect(await pushAgain(repo, [secret("a.ts", long)], true)).toBe(0)
            expect(JSON.parse(stdoutLines.join("")).acknowledgedFromMemory).toBe(1)
            expect(stderrLines.join("")).toContain("a.ts")
        })

        it("stops for a new file, a changed value, or a second occurrence", async () => {
            const repo = warnedRepo()
            await acknowledgeFirst(repo, [secret("a.ts", long)])
            for (const findings of [
                [secret("a.ts", long), secret("b.ts", long)],
                [secret("a.ts", "value Qq1w…X9 (31 chars)")],
                [secret("a.ts", long), secret("a.ts", long)],
            ]) {
                expect(await pushAgain(repo, findings)).toBe(1)
                expect(stdoutLines.join("")).toContain("The preflight has warnings")
            }
        })

        it("never remembers length-bucketed short values", async () => {
            const repo = warnedRepo()
            await acknowledgeFirst(repo, [secret("a.ts", "8-19 chars")])
            expect(await pushAgain(repo, [secret("a.ts", "8-19 chars")])).toBe(1)
        })

        it("stops for a new short value beside a remembered one in the same file", async () => {
            const repo = warnedRepo()
            await acknowledgeFirst(repo, [secret("a.ts", long)])
            expect(await pushAgain(repo, [secret("a.ts", long), secret("a.ts", "8-19 chars")])).toBe(1)
        })

        it("always stops for a trusted kernel file warning", async () => {
            const repo = warnedRepo()
            const trusted = { severity: "WARNING", rule: "kernel.trusted_file_changed", path: ".gitleaks.toml", line: null, message: ".gitleaks.toml: allowlist changed since the last accepted push." }
            await acknowledgeFirst(repo, [secret("a.ts", long), trusted])
            expect(await pushAgain(repo, [secret("a.ts", long), trusted])).toBe(1)
            expect(await pushAgain(repo, [trusted])).toBe(1)
        })

        it("ignores an acknowledgement file inside the project", async () => {
            const repo = warnedRepo()
            const { findingFingerprint } = await import("../src/acknowledgements.js")
            mkdirSync(join(repo, ".spaceboy"), { recursive: true })
            const key = findingFingerprint(secret("a.ts", long))
            writeFileSync(join(repo, ".spaceboy", "acknowledged.json"), JSON.stringify({ counts: { [key]: 5 }, findings: [key] }))
            expect(await pushAgain(repo, [secret("a.ts", long)])).toBe(1)
        })
    })

    it("push names a stale pending adoption and the exact command that clears it, before uploading", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
        mockGraphql({ repoAdoptions: [adoption("AWAITING_CONFIRMATION", { id: "rad_old", sourceLabel: "app@0ld" })] })

        const exitCode = await run(["--json", "push", "--project", "prj_1", "--source", repo])

        expect(exitCode).toBe(1)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.message).toContain("rad_old (app@0ld, AWAITING_CONFIRMATION")
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy projects adoption cancel rad_old" })
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("push prints a summary of the warning kinds right above the final error", async () => {
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "hi\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
        const warned = warnedAdoption()
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: warned })
        mockGraphql({ cancelRepoAdoption: { ...warned, status: "CANCELLED" } })

        expect(await run(["push", "--project", "prj_1", "--source", repo])).toBe(1)

        const stdout = stdoutLines.join("")
        const summaryAt = stdout.lastIndexOf("Warnings to acknowledge:")
        expect(summaryAt).toBeGreaterThan(stdout.lastIndexOf("secret.generic-api-key  a.ts:1"))
        expect(stdout.slice(summaryAt)).toContain("12 x secret.generic-api-key")
        expect(stdout.slice(summaryAt)).toContain("1 x content.binary_executable")
        expect(stdout.slice(summaryAt)).toContain("Possible secrets (value redacted):")
        expect(stdout.slice(summaryAt)).toContain("  a.ts:1  secret.generic-api-key  Zq8v…J6 (24 chars)")
    })

    it("warningSummary lists secret locations with redacted excerpts, capped", () => {
        const report = warnedAdoption().report
        const many = Array.from({ length: SECRET_LOCATION_LIMIT + 5 }, (_, index) => ({
            severity: "WARNING",
            rule: "secret.generic-api-key",
            path: `docs/page${index}.md`,
            line: index + 1,
            message: index === 0 ? "A possible secret (value (8 chars), redacted); CI will flag it." : `A possible secret (value abcd…${String(index).padStart(2, "0")} (40 chars), redacted).`,
        }))
        report.findings = [
            { severity: "BLOCKING", rule: "secret.aws-access-token", path: "docs/setup.md", line: 2, message: "A credential-shaped value (value AKIA…3W (20 chars), redacted); rotate it." },
            ...many,
            { severity: "INFO", rule: "secret.generic-api-key", path: "test/AiTest.ts", line: 3, message: "Unchanged from the template" },
        ] as never
        const summary = warningSummary(report, "rad_9")
        const lines = summary.split("\n")
        expect(lines).toContain("  docs/setup.md:2  secret.aws-access-token  AKIA…3W (20 chars)")
        expect(lines).toContain("  docs/page0.md:1  secret.generic-api-key  (8 chars)")
        expect(lines).toContain("  docs/page1.md:2  secret.generic-api-key  abcd…01 (40 chars)")
        expect(summary).not.toContain("test/AiTest.ts")
        expect(lines.filter((line) => /^  \S+:\d+  secret\./.test(line))).toHaveLength(SECRET_LOCATION_LIMIT)
        expect(lines.at(-1)).toBe("  and 6 more; full report: spaceboy projects adoption show rad_9")
    })

    it("warningSummary never prints a message without a redacted excerpt", () => {
        const report = warnedAdoption().report
        report.findings = [
            { severity: "WARNING", rule: "secret.generic-api-key", path: "a.ts", line: 4, message: "A possible secret (the value is not shown)." },
        ] as never
        expect(warningSummary(report)).toContain("  a.ts:4  secret.generic-api-key  (value not shown)")
    })

    it("warningSummary names each changed trusted kernel file and the kind of change", () => {
        const report = warnedAdoption().report
        report.findings = [
            {
                severity: "WARNING",
                rule: "kernel.trusted_file_changed",
                path: ".github/workflows/ci.yml",
                message: ".github/workflows/ci.yml: modified since the last accepted push. Its result is the production deploy gate; the platform does not check its contents.",
            },
            {
                severity: "WARNING",
                rule: "kernel.trusted_file_changed",
                path: ".github/actions/setup/action.yml",
                message: ".github/actions/setup/action.yml: added since the last accepted push. Workflows run it with the repository's secrets; the platform does not check its contents.",
            },
        ] as never
        report.ruleCounts = [{ rule: "kernel.trusted_file_changed", count: 2 }] as never
        const lines = warningSummary(report).split("\n")
        expect(lines).toContain("  2 x kernel.trusted_file_changed")
        expect(lines).toContain("  .github/workflows/ci.yml  modified since the last accepted push")
        expect(lines).toContain("  .github/actions/setup/action.yml  added since the last accepted push")
    })

    it("projects delete requires --yes, then deletes", async () => {
        expect(await run(["projects", "delete", "prj_1"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()

        mockGraphql({ deleteProject: { id: "prj_1", accountId: "acct_1", name: "notes", environmentCount: 2, createdTime: "x" } })
        expect(await run(["projects", "delete", "prj_1", "--yes"])).toBe(0)
        expect(body(0).query).toContain("deleteProject")
        expect(body(0).variables.input).toMatchObject({ id: "prj_1" })
    })

    it("deploy defaults to development and adds the endpoints to --json output", async () => {
        mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
        mockGraphql({ environmentDeployById: succeededDeploy })
        mockGraphql(infrastructure)

        const exitCode = await run(["--json", "deploy", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        expect(body(0).variables.input).toMatchObject({ target: "DEVELOPMENT" })
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.endpoints).toEqual({
            appUrl: "https://notes.dev-sites.spaceboy.ai",
            graphqlUrl: "https://us-central1-proj.cloudfunctions.net/notesdev__graphql__request__api",
            authUrl: "https://us-central1-proj.cloudfunctions.net/notesdev__auth__request__api",
            functionsBaseUrl: "https://us-central1-proj.cloudfunctions.net/notesdev__",
        })
    })

    it("deploy prints a deploy notice loudly (code, fix, docs) and adds it to --json output", async () => {
        const notice = {
            code: "SIGN_IN_MAIL_KERNEL_TOO_OLD",
            message: "This project's kernel cannot send sign-in mail on this platform version: ...",
            nextCommand: "spaceboy kernel upgrade --project prj_1",
            url: "https://spaceboy.ai/docs/agents/sign-in-and-users#sign-in-email",
        }
        const deployOnce = async (args: string[]): Promise<number> => {
            mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
            mockGraphql({ environmentDeployById: succeededDeploy })
            mockGraphql(infrastructure)
            mockGraphql({ environmentDeployById: { id: succeededDeploy.id, notices: [notice] } })
            return run(args)
        }
        expect(await deployOnce(["--json", "deploy", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join("")).notices).toEqual([notice])

        stdoutLines.length = 0
        expect(await deployOnce(["deploy", "--project", "prj_1"])).toBe(0)
        const printed = stderrLines.join("\n")
        expect(printed).toContain("WARNING SIGN_IN_MAIL_KERNEL_TOO_OLD: This project's kernel cannot send sign-in mail on this platform version")
        expect(printed).toContain("Fix:  spaceboy kernel upgrade --project prj_1")
        expect(printed).toContain("Docs: https://spaceboy.ai/docs/agents/sign-in-and-users#sign-in-email")
    })

    it("deploy prints the development sign-in scopes as a note, not a warning", async () => {
        const notice = {
            code: "DEV_SIGNIN_SCOPES_GRANTED",
            message: "Development GitHub sign-in uses Spaceboy's shared client and requests: read:user, user:email, public_repo.",
            nextCommand: 'Edit "authScopes": {"github": [...]} in repobot.deploy.json, then deploy again',
            url: "https://spaceboy.ai/docs/agents/sign-in-and-users#github-and-google-sign-in",
        }
        mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
        mockGraphql({ environmentDeployById: succeededDeploy })
        mockGraphql(infrastructure)
        mockGraphql({ environmentDeployById: { id: succeededDeploy.id, notices: [notice] } })
        expect(await run(["deploy", "--project", "prj_1"])).toBe(0)
        const printed = stderrLines.join("\n")
        expect(printed).toContain("NOTE DEV_SIGNIN_SCOPES_GRANTED: Development GitHub sign-in uses Spaceboy's shared client and requests: read:user, user:email, public_repo.")
        expect(printed).toContain('Change: Edit "authScopes"')
        expect(printed).not.toContain("WARNING DEV_SIGNIN_SCOPES_GRANTED")
    })

    it("deploy against an API without notices still succeeds and prints none", async () => {
        mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
        mockGraphql({ environmentDeployById: succeededDeploy })
        mockGraphql(infrastructure)
        fetchMock.mockResolvedValueOnce({
            status: 200,
            headers: new Headers(),
            json: async () => ({ errors: [{ message: 'Cannot query field "notices" on type "EnvironmentDeploy".' }] }),
        })
        expect(await run(["--json", "deploy", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join("")).notices).toBeUndefined()
    })

    /** A linked checkout: the init commit, then `extra` local commits. */
    function linkedCheckout(extra: number): string {
        const repo = join(scratch, "linked")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, "README.md"), "starter\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "Spaceboy project prj_1 at main"])
        for (let index = 0; index < extra; index += 1) {
            writeFileSync(join(repo, `change-${index}.txt`), `${index}\n`)
            execFileSync("git", ["-C", repo, "add", "-A"])
            execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", `change ${index}`])
        }
        writeProjectLink(repo, "prj_1")
        return repo
    }

    function sha(repo: string, rev: string): string {
        return execFileSync("git", ["-C", repo, "rev-parse", rev], { encoding: "utf8" }).trim()
    }

    it("deploy from a linked checkout warns that local commits are not hosted, names push, and still deploys", async () => {
        const repo = linkedCheckout(3)
        const pushed = sha(repo, "HEAD~2").slice(0, 8)
        const cwd = process.cwd()
        process.chdir(repo)
        try {
            mockGraphql({ repoAdoptions: [adoption("ACCEPTED", { sourceLabel: `linked@${pushed}` })] })
            mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
            mockGraphql({ environmentDeployById: succeededDeploy })
            mockGraphql(infrastructure)

            const exitCode = await run(["--json", "deploy"])

            expect(exitCode).toBe(0)
            const warning = stderrLines.join("")
            expect(warning).toContain(`2 local commit(s) since the last push (${pushed}) are not hosted`)
            expect(warning).toContain("spaceboy push --project prj_1")
            const output = JSON.parse(stdoutLines.join(""))
            expect(output.status).toBe("SUCCEEDED")
            expect(output.unshippedLocalWork).toMatchObject({ commitsAhead: 2, uncommittedChanges: 0, command: "spaceboy push --project prj_1" })
        } finally {
            process.chdir(cwd)
        }
    })

    it("the unshipped check: quiet when HEAD was pushed; counts never-pushed commits after init; notes uncommitted changes", async () => {
        const repo = linkedCheckout(2)
        mockGraphql({ repoAdoptions: [adoption("ACCEPTED", { sourceLabel: `linked@${sha(repo, "HEAD").slice(0, 8)}` })] })
        expect(await findUnshippedLocalWork(repo, "prj_1")).toBeNull()

        mockGraphql({ repoAdoptions: [] })
        expect(await findUnshippedLocalWork(repo, "prj_1")).toMatchObject({ commitsAhead: 2, lastPushed: null })

        writeFileSync(join(repo, "README.md"), "edited\n")
        mockGraphql({ repoAdoptions: [adoption("ACCEPTED", { sourceLabel: `linked@${sha(repo, "HEAD").slice(0, 8)}` })] })
        const dirty = await findUnshippedLocalWork(repo, "prj_1")
        expect(dirty).toMatchObject({ commitsAhead: 0, uncommittedChanges: 1 })
        expect(dirty!.message).toContain('git add -A && git commit -m "..." && spaceboy push --project prj_1')

        // A failed lookup never stands in the way of the deploy.
        fetchMock.mockRejectedValueOnce(new Error("offline"))
        expect(await findUnshippedLocalWork(repo, "prj_1")).toBeNull()
    })

    it("an init-only checkout has nothing unshipped", async () => {
        const repo = linkedCheckout(0)
        mockGraphql({ repoAdoptions: [] })
        expect(await findUnshippedLocalWork(repo, "prj_1")).toBeNull()
    })
})
