import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { adoptionPolling, packSource } from "../src/commands/adopt.js"
import { deployPolling } from "../src/commands/deploy.js"
import { runCli } from "../src/program.js"
import { alreadyMergedAdoption, checkEnvironment, firstErrors, redact, runProjectCheck, stopProjectChecks } from "../src/pushPreflight.js"
import { createdTables } from "../src/starterTables.js"
import { admission, fetchAnsweringAdmission } from "./admissionCheck.js"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const savedAdoptionPolling = { ...adoptionPolling }
const savedDeployPolling = { ...deployPolling }
const gitIdentity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"]

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data, errors }) })
}

/** Every GraphQL operation the push sent (the admission check is recorded separately). */
function operations(): string[] {
    return fetchMock.mock.calls
        .map((call) => String((call[1] as { body?: string } | undefined)?.body ?? ""))
        .filter((body) => body.startsWith("{"))
        .map((body) => /(?:query|mutation) (\w+)/.exec((JSON.parse(body) as { query: string }).query)?.[1] ?? "?")
}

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
        createdTime: "2026-12-09T10:00:00Z",
        ...extra,
    }
}

const deploy = (status: string, extra: object = {}) => ({
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_dev",
    environmentName: "Dev",
    environmentMode: "DEVELOPMENT",
    status,
    stage: null,
    resultUrl: status === "SUCCEEDED" ? "https://notes.dev-sites.spaceboy.ai" : null,
    failureReason: status === "FAILED" ? "The organization's free development environment is in use." : null,
    createdTime: "2026-12-09T10:00:00Z",
    finishedAt: null,
    ...extra,
})

function makeRepo(files: Record<string, string> = { "README.md": "hi\n" }): string {
    const repo = join(scratch, "app")
    mkdirSync(repo)
    execFileSync("git", ["-C", repo, "init", "--quiet"])
    for (const [path, content] of Object.entries(files)) {
        writeFileSync(join(repo, path), content)
    }
    execFileSync("git", ["-C", repo, "add", "-A"])
    execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
    mkdirSync(join(repo, ".spaceboy"))
    writeFileSync(join(repo, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))
    return repo
}

/** The push's writes: the hosted repository is touched by any of these. */
const WRITES = ["CliCreateRepoAdoption", "CliSubmitRepoAdoption", "CliConfirmRepoAdoption", "CliAcceptRepoAdoption"]

describe("push preflight: nothing is written before what is knowable is checked", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-push-preflight-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        adoptionPolling.intervalMs = 0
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
        vi.stubGlobal("fetch", fetchAnsweringAdmission(fetchMock))
        fetchMock.mockReset()
    })

    afterEach(() => {
        Object.assign(adoptionPolling, savedAdoptionPolling)
        Object.assign(deployPolling, savedDeployPolling)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("refuses on the free development limit before uploading: the hosted repository is untouched, the safe option first", async () => {
        const repo = makeRepo({ "README.md": "hi\n", "repobot.deploy.json": '{"capabilities":["AUTH"]}\n' })
        mockGraphql({ repoAdoptions: [] })
        const message =
            'The organization\'s free development environment is in use by project "Other" (prj_other). Options, safest first: (1) publish this project, which costs $10 a month: `spaceboy billing publish --project prj_1` states the price and charges only once it is confirmed; it deploys nothing. Then push again; (2) move the free development environment to this project: `spaceboy undeploy --project prj_other --target development` PERMANENTLY DELETES that project\'s development environment and all its data.'
        admission.refusal = {
            message,
            extensions: {
                code: "FAILED_PRECONDITION",
                usageBilling: { code: "FREE_DEVELOPMENT_LIMIT", projectId: "prj_1", blockingProjectId: "prj_other", amountUsd: 10, nextCommand: "spaceboy billing publish --project prj_1" },
            },
        }

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(4)
        expect(operations().filter((name) => WRITES.includes(name))).toEqual([])
        expect(fetchMock.mock.calls.some((call) => String(call[0]).startsWith("https://storage"))).toBe(false)
        // The tree's own manifest is what the check judges.
        expect(admission.asked).toEqual([{ projectId: "prj_1", target: "DEVELOPMENT", deployManifest: '{"capabilities":["AUTH"]}\n' }])
        const error = JSON.parse(stdoutLines.join("")).error
        expect(error.code).toBe("FREE_DEVELOPMENT_LIMIT")
        expect(error.message).toContain("nothing was committed, opened or merged")
        expect(error.message).toContain('in use by project "Other" (prj_other)')
        // Only the person can choose (money or deleted data): no command is the next step, the options are listed.
        expect(error.nextCommand ?? error.action?.value).toBeUndefined()
        expect(error.message).toContain("Ask your person which option they want")
        expect(error.details.usageBilling.nextCommand).toBeUndefined()
        expect(error.details.usageBilling.options.map((option: { option: string; command: string }) => [option.option, option.command])).toEqual([
            ["publish", "spaceboy billing publish --project prj_1"],
            ["free_development_environment", "spaceboy undeploy --project prj_other --target development"],
            ["other_organization", "spaceboy start --org <organization>"],
        ])
        expect(JSON.stringify(error)).not.toContain("--force")
    })

    it.each([
        ["DEPLOY_MINUTES_USED", { code: "FAILED_PRECONDITION", usageBilling: { code: "DEPLOY_MINUTES_USED", projectId: "prj_1" } }, 4],
        ["RATE_LIMITED", { code: "FAILED_PRECONDITION", usageBilling: { code: "RATE_LIMITED", projectId: "prj_1" } }, 4],
        ["ACCOUNT_NOT_SAVED", { code: "FAILED_PRECONDITION", usageBilling: { code: "ACCOUNT_NOT_SAVED", projectId: "prj_1" } }, 4],
        ["CUSTOMER_CODE_PAUSED", { code: "FAILED_PRECONDITION", customerCodePaused: { code: "CUSTOMER_CODE_PAUSED", path: "DEPLOY", contact: "x" } }, 5],
        ["a project being deleted", { code: "FAILED_PRECONDITION" }, 4],
    ])("refused for %s: nothing uploaded or written", async (_name, extensions, exit) => {
        const repo = makeRepo()
        mockGraphql({ repoAdoptions: [] })
        admission.refusal = { message: "Refused.", extensions }
        const exitCode = await run(["--json", "push", "--source", repo])
        expect(exitCode).toBe(exit)
        expect(operations().filter((name) => WRITES.includes(name))).toEqual([])
        expect(JSON.parse(stdoutLines.join("")).error.message).toContain("nothing was committed, opened or merged")
    })

    it("push --no-deploy does not ask about the deploy", async () => {
        const repo = makeRepo()
        mockGraphql({ repoAdoptions: [] })
        mockGraphql(null, [{ message: "stop here", extensions: { code: "INTERNAL" } }])
        await run(["--json", "push", "--source", repo, "--no-deploy"])
        expect(admission.asked).toEqual([])
    })

    it("an older server without the check lets the push go on", async () => {
        const repo = makeRepo()
        mockGraphql({ repoAdoptions: [] })
        admission.refusal = { message: 'Cannot query field "deployAdmissionCheck" on type "Query".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }
        mockGraphql(null, [{ message: "stop here", extensions: { code: "INTERNAL" } }])
        await run(["--json", "push", "--source", repo])
        expect(operations()).toContain("CliCreateRepoAdoption")
    })

    it("runs the project's `npm run check` alongside the upload and refuses on failure with the first errors: nothing committed, opened or merged", async () => {
        const failing = "node -e \"console.log('> tsc --noEmit'); console.error('src/app.ts(3,7): error TS2322: Type string is not assignable to type number.'); process.exit(2)\""
        const repo = makeRepo({ "README.md": "hi\n", "package.json": JSON.stringify({ scripts: { check: failing } }) })
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ cancelRepoAdoption: adoption("CANCELLED") })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(1)
        // The upload ran with the check; the commit, the pull request and the merge waited for it.
        expect(operations().filter((name) => WRITES.includes(name))).toEqual(["CliCreateRepoAdoption", "CliSubmitRepoAdoption"])
        expect(operations()).toContain("CliCancelRepoAdoption")
        const error = JSON.parse(stdoutLines.join("")).error
        expect(error.code).toBe("CHECK_FAILED")
        expect(error.message).toContain("nothing was committed, opened or merged")
        expect(error.details.errors).toEqual(["src/app.ts(3,7): error TS2322: Type string is not assignable to type number."])
        expect(error.details.pushWithoutCheck).toBe(`spaceboy push --source ${repo} --no-check`)
        expect(error.action).toEqual({ kind: "run_command", value: "npm run check" })
    })

    it("the check and the upload overlap: the push's wall time is about the longer of the two, not their sum", async () => {
        // A check that takes 1.5 s, and an upload + preflight that take 1.5 s.
        const slow = "node -e \"setTimeout(() => process.exit(0), 1500)\""
        const repo = makeRepo({ "README.md": "hi\n", "package.json": JSON.stringify({ scripts: { check: slow } }) })
        const later = <T,>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 1500))
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockImplementationOnce(() => later({ status: 200, ok: true, headers: new Headers() }))
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW") })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED", { id: "edp_9" }) })

        const started = Date.now()
        const exitCode = await run(["--json", "push", "--source", repo, "--no-wait"])
        const elapsed = Date.now() - started

        expect(exitCode).toBe(0)
        expect(elapsed).toBeLessThan(2900)
        expect(stderrLines.join("")).toContain("check passed")
        // The commit came after the check's verdict.
        const out = stderrLines.join("")
        expect(out.indexOf("check passed")).toBeLessThan(out.indexOf("[2/4] Commit and pull request"))
    })

    it("a check that fails only after the preflight finished still stops the push before the commit", async () => {
        const slow = "node -e \"setTimeout(() => process.exit(3), 800)\""
        const repo = makeRepo({ "README.md": "hi\n", "package.json": JSON.stringify({ scripts: { check: slow } }) })
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ cancelRepoAdoption: adoption("CANCELLED") })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(1)
        expect(operations()).not.toContain("CliConfirmRepoAdoption")
        expect(operations()).not.toContain("CliAcceptRepoAdoption")
        expect(JSON.parse(stdoutLines.join("")).error.code).toBe("CHECK_FAILED")
    })

    it("a check that leaves the folder dirty: the note after it passes names what is not in the push", async () => {
        const writes = "node -e \"require('fs').writeFileSync('generated.ts', 'x'); setTimeout(() => process.exit(0), 300)\""
        const repo = makeRepo({ "README.md": "hi\n", "package.json": JSON.stringify({ scripts: { check: writes } }) })
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW") })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED", { id: "edp_9" }) })

        expect(await run(["--json", "push", "--source", repo, "--no-wait"])).toBe(0)
        const out = stderrLines.join("")
        expect(out).toMatch(/Note: 1 uncommitted change\(s\) appeared while the check ran and are not in this push \(only the last commit is\): generated\.ts/)
        expect(out.indexOf("check passed")).toBeLessThan(out.indexOf("appeared while the check ran"))
        // Packing, while the check was still running, said nothing about the folder.
        expect(out).not.toContain("are not included; only HEAD")
    })

    const foreverCheck = (pidFile: string) =>
        `node -e "require('fs').writeFileSync(${JSON.stringify(pidFile).replace(/"/g, "'")}, String(process.pid)); setInterval(() => {}, 1000)"`
    const waitForFile = async (file: string) => {
        for (let i = 0; i < 200 && !existsSync(file); i++) {
            await new Promise((resolve) => setTimeout(resolve, 50))
        }
    }
    const expectDead = async (pidFile: string) =>
        vi.waitFor(
            () => {
                const pid = Number(readFileSync(pidFile, "utf8"))
                expect(() => process.kill(pid, 0)).toThrow()
            },
            { timeout: 10_000, interval: 100 },
        )

    it("an upload that fails while the check runs stops the check's process group instead of waiting for it", async () => {
        const pidFile = join(scratch, "check.pid")
        const repo = makeRepo({ "README.md": "hi\n", "package.json": JSON.stringify({ scripts: { check: foreverCheck(pidFile) } }) })
        mockGraphql({ repoAdoptions: [] })
        // The upload fails once the check is really running (its node wrote its pid).
        fetchMock.mockImplementationOnce(async () => {
            await waitForFile(pidFile)
            return { status: 200, ok: true, headers: new Headers(), json: async () => ({ data: null, errors: [{ message: "upload refused", extensions: { code: "INTERNAL" } }] }) }
        })
        const sigintListeners = process.listenerCount("SIGINT")

        const started = Date.now()
        const exitCode = await run(["--json", "push", "--source", repo, "--check-timeout", "60"])
        expect(exitCode).not.toBe(0)
        expect(Date.now() - started).toBeLessThan(20_000)
        expect(JSON.parse(stdoutLines.join("")).error.message).toContain("upload refused")
        // npm's grandchild (the check's own node) is gone, and the CLI's signal hooks with it.
        await expectDead(pidFile)
        expect(process.listenerCount("SIGINT")).toBe(sigintListeners)
    })

    it("a push that throws before waiting for the check (packing) ends the check with it", async () => {
        // A clean folder with no commit: the check starts, then packing throws.
        const repo = join(scratch, "app")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        writeFileSync(join(repo, ".git", "info", "exclude"), "package.json\n")
        const pidFile = join(scratch, "check.pid")
        writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { check: foreverCheck(pidFile) } }))
        mkdirSync(join(repo, ".spaceboy"))
        writeFileSync(join(repo, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))
        mockGraphql({ repoAdoptions: [] })
        const sigintListeners = process.listenerCount("SIGINT")

        const exitCode = await run(["--json", "push", "--source", repo, "--check-timeout", "60"])
        expect(exitCode).toBe(2)
        expect(JSON.parse(stdoutLines.join("")).error.message).toContain("not a git checkout with a commit")
        // Stopped in push's finally: the hooks are gone at once, and nothing of the check runs on.
        expect(process.listenerCount("SIGINT")).toBe(sigintListeners)
        await new Promise((resolve) => setTimeout(resolve, 1500))
        if (existsSync(pidFile)) {
            await expectDead(pidFile)
        }
    })

    it("--no-check skips the project's check", async () => {
        const repo = makeRepo({ "README.md": "hi\n", "package.json": JSON.stringify({ scripts: { check: "node -e process.exit(1)" } }) })
        mockGraphql({ repoAdoptions: [] })
        mockGraphql(null, [{ message: "stop here", extensions: { code: "INTERNAL" } }])
        await run(["--json", "push", "--source", repo, "--no-check"])
        expect(operations()).toContain("CliCreateRepoAdoption")
        expect(stderrLines.join("")).not.toContain("npm run check")
    })

    it("push, deploy fails, push again: the merged tree is recognised, no second pull request, and it says so", async () => {
        const repo = makeRepo()
        // The first push merged this tree (PR #1); its deploy then failed.
        const sha256 = packSource(repo).sha256
        const merged = adoption("ACCEPTED", { id: "rad_first", archiveSha256: sha256, prNumber: 1, prUrl: "https://github.test/pr/1", commitSha: "f00".padEnd(40, "0"), deployId: "edp_0" })
        // Main's head is still that merge.
        admission.mainHeadSha = "f00".padEnd(40, "0")
        mockGraphql({ repoAdoptions: [merged] })
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED", { id: "edp_2" }) })
        mockGraphql({ environmentDeployById: deploy("SUCCEEDED", { id: "edp_2" }) })

        const exitCode = await run(["--json", "push", "--source", repo])

        expect(exitCode).toBe(0)
        expect(operations().filter((name) => WRITES.includes(name))).toEqual([])
        const request = fetchMock.mock.calls
            .map((call) => String((call[1] as { body?: string } | undefined)?.body ?? ""))
            .find((body) => body.includes("userDidRequestEnvironmentDeploy"))!
        expect(JSON.parse(request).variables.input).toMatchObject({ projectId: "prj_1", target: "DEVELOPMENT", trigger: "CLI_DEPLOY" })
        const out = JSON.parse(stdoutLines.join(""))
        expect(out).toMatchObject({ status: "SUCCEEDED", alreadyMerged: true, deployId: "edp_2" })
        expect(stderrLines.join("")).toContain("This commit is already on main: push rad_first merged the same tree (https://github.test/pr/1")
        expect(stderrLines.join("")).toContain("No new pull request was opened.")
    })

    it("push again after main moved: no false 'already on main', the tree is pushed as usual", async () => {
        const repo = makeRepo()
        const sha256 = packSource(repo).sha256
        const merged = adoption("ACCEPTED", { id: "rad_first", archiveSha256: sha256, prNumber: 1, commitSha: "f00".padEnd(40, "0") })
        // Another commit landed on main after that merge (the console agent, say).
        admission.mainHeadSha = "bee".padEnd(40, "0")
        mockGraphql({ repoAdoptions: [merged] })
        mockGraphql(null, [{ message: "stop here", extensions: { code: "INTERNAL" } }])

        await run(["--json", "push", "--source", repo])

        expect(operations()).toContain("CliCreateRepoAdoption")
        expect(stderrLines.join("")).not.toContain("already on main")
    })

    it("main's head unknown (an older server): pushed as usual", () => {
        const merged = adoption("ACCEPTED", { archiveSha256: "b".repeat(64), commitSha: "f00" })
        expect(alreadyMergedAdoption([merged] as never, "b".repeat(64), null)).toBeUndefined()
        expect(alreadyMergedAdoption([merged] as never, "b".repeat(64), "f00".padEnd(40, "0"))).toBeDefined()
    })

    it("a changed tree after a merged push is pushed as usual", () => {
        const head = "abc".padEnd(40, "0")
        const latest = adoption("ACCEPTED", { archiveSha256: "b".repeat(64), commitSha: head, createdTime: "2026-12-09T11:00:00Z" })
        const older = adoption("ACCEPTED", { archiveSha256: "c".repeat(64), commitSha: "def", createdTime: "2026-12-09T09:00:00Z" })
        expect(alreadyMergedAdoption([older, latest] as never, "b".repeat(64), head)?.archiveSha256).toBe("b".repeat(64))
        // Only the newest merge counts: an older tree pushed again replaces what came after it.
        expect(alreadyMergedAdoption([older, latest] as never, "c".repeat(64), head)).toBeUndefined()
        expect(alreadyMergedAdoption([adoption("REJECTED", { archiveSha256: "b".repeat(64), commitSha: head })] as never, "b".repeat(64), head)).toBeUndefined()
    })

    it("push --no-wait returns the deploy id and the command that follows it", async () => {
        const repo = makeRepo()
        mockGraphql({ repoAdoptions: [] })
        mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
        mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
        mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW") })
        mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy("QUEUED", { id: "edp_9" }) })

        const exitCode = await run(["--json", "push", "--source", repo, "--no-wait"])

        expect(exitCode).toBe(0)
        expect(operations()).not.toContain("CliEnvironmentDeployById")
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ status: "DEPLOY_REQUESTED", deployId: "edp_9", next: "spaceboy deploys wait edp_9" })
    })

    describe("the local check gate", () => {
        const project = (check: string): string => {
            const dir = join(scratch, `check-${Math.random().toString(36).slice(2)}`)
            mkdirSync(dir)
            writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { check } }))
            return dir
        }
        const gate = (source: string, extra: Partial<Parameters<typeof runProjectCheck>[0]> = {}) =>
            runProjectCheck({ source, rerunWithoutCheck: "spaceboy push --no-check", timeoutSeconds: 60, dirty: false, ...extra })

        it("a check that never ends is stopped at the timeout: CHECK_TIMEOUT, naming --no-check", async () => {
            const source = project("node -e \"setInterval(() => {}, 1000)\"")
            const started = Date.now()
            const error = await gate(source, { timeoutSeconds: 1 }).then(() => undefined, (failure: unknown) => failure)
            expect(Date.now() - started).toBeLessThan(20_000)
            expect(error).toMatchObject({ apiCode: "CHECK_TIMEOUT" })
            expect((error as Error).message).toContain("--no-check")
            expect((error as Error).message).toContain("--check-timeout")
        })

        it("npm that cannot be started is not 'your code failed': a warning, and the push goes on", async () => {
            const source = project("exit 1")
            const path = process.env["PATH"]
            process.env["PATH"] = join(scratch, "no-such-bin")
            try {
                await expect(gate(source)).resolves.toBeUndefined()
            } finally {
                process.env["PATH"] = path
            }
            expect(stderrLines.join("")).toContain("could not be judged")
        })

        it("the check gets no CLI credentials, and the output is redacted of them", async () => {
            process.env["SPACEBOY_API_KEY"] = "rbk_PROBE_SECRET_123"
            process.env["REPOBOT_API_KEY"] = "rbk_PROBE_SECRET_456"
            const source = project(
                "node -e \"console.error('error: key=' + (process.env.SPACEBOY_API_KEY || 'none') + ' ' + (process.env.REPOBOT_API_KEY || 'none')); process.exit(1)\"",
            )
            try {
                await gate(source)
                expect.unreachable()
            } catch (error) {
                const details = (error as { details: { errors: string[] } }).details
                expect(details.errors).toEqual(["error: key=none none"])
            }
            expect(checkEnvironment({ SPACEBOY_API_KEY: "x".repeat(10), PATH: "/bin" }).env).toMatchObject({ PATH: "/bin" })
            expect(checkEnvironment({ SPACEBOY_API_KEY: "x".repeat(10) }).env["SPACEBOY_API_KEY"]).toBeUndefined()
            expect(redact("token rbk_PROBE_SECRET_123 here", ["rbk_PROBE_SECRET_123"])).toBe("token [redacted] here")
            delete process.env["REPOBOT_API_KEY"]
        })

        it("while a check runs the CLI kills it on SIGINT, SIGTERM and exit; stopProjectChecks ends it at once", async () => {
            const source = project("node -e \"setInterval(() => {}, 1000)\"")
            const before = { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM"), exit: process.listenerCount("exit") }
            const running = gate(source)
            expect(process.listenerCount("SIGINT")).toBe(before.SIGINT + 1)
            expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM + 1)
            expect(process.listenerCount("exit")).toBe(before.exit + 1)
            const started = Date.now()
            stopProjectChecks()
            await expect(running).resolves.toBeUndefined()
            expect(Date.now() - started).toBeLessThan(5_000)
            expect(process.listenerCount("SIGINT")).toBe(before.SIGINT)
            expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM)
            expect(process.listenerCount("exit")).toBe(before.exit)
            expect(stderrLines.join("")).not.toContain("could not be judged")
        })

        it("with uncommitted changes the check is not run, and it says why (push sends the last commit)", async () => {
            const source = project("exit 1")
            await expect(gate(source, { dirty: true })).resolves.toBeUndefined()
            expect(stderrLines.join("")).toContain("checks the working tree, which has uncommitted changes")
        })
    })

    it("firstErrors keeps the error lines, in order, and falls back to the tail", () => {
        expect(firstErrors("> tsc\nsrc/a.ts:1:2 - error TS1: x\nok\nsrc/b.ts(2,3): error TS2: y\n", 5)).toEqual([
            "src/a.ts:1:2 - error TS1: x",
            "src/b.ts(2,3): error TS2: y",
        ])
        expect(firstErrors("one\ntwo\nthree\n", 2)).toEqual(["two", "three"])
    })
})

describe("list-style commands take `list`", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-list-alias-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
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
        Object.assign(deployPolling, savedDeployPolling)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
    })

    it.each([
        [["deploys", "list"], { environmentDeploys: [] }],
        [["reviews", "list"], { repoPromotions: [] }],
        [["builds", "list", "ios"], { iosBuilds: [] }],
    ])("%j works like the bare command", async (args, data) => {
        mockGraphql(data)
        expect(await run(["--json", ...args, "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toEqual([])
    })

    it("deploys wait <id> waits for one deploy and exits 0 only if it succeeded", async () => {
        mockGraphql({ environmentDeployById: deploy("FAILED") })
        expect(await run(["--json", "deploys", "wait", "edp_1"])).toBe(1)
        expect(JSON.parse(stdoutLines.join("")).error.code).toBe("DEPLOY_FAILED")
    })

    it("an unknown word is a usage error that names the words", async () => {
        expect(await run(["deploys", "lsit", "--project", "prj_1"])).toBe(2)
        expect(stderrLines.join("")).toContain("use list, show <deployId> or wait <deployId>")
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

describe("db tables: the app's own tables", () => {
    let cwd: string
    beforeEach(() => {
        resetVersionWarningForTests()
        cwd = process.cwd()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-db-tables-"))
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
    })
    afterEach(() => {
        process.chdir(cwd)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
    })

    const table = (name: string) => ({ name, rowEstimate: 1, columns: [{ name: "id", dataType: "text", isNullable: false, isPrimaryKey: true }] })

    it("hides the starter's tables (from the recorded starter's migrations) unless --all", async () => {
        const repo = join(scratch, "app")
        const migrations = join(repo, "firebase", "functions", "migrations")
        mkdirSync(migrations, { recursive: true })
        writeFileSync(join(migrations, "20260717T000001__create_identity.sql"), "CREATE TABLE users (id text);\nCREATE TABLE accounts (id text);\n")
        execFileSync("git", ["-C", repo, "init", "--quiet"])
        execFileSync("git", ["-C", repo, "add", "-A"])
        const tree = execFileSync("git", ["-C", repo, "write-tree"], { encoding: "utf8" }).trim()
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", `Spaceboy project prj_1 at main\n\nSpaceboy-Starter-Tree: ${tree}`])
        writeFileSync(join(migrations, "20261209T000001__create_bookings.sql"), "CREATE TABLE bookings (id text);\n")
        execFileSync("git", ["-C", repo, "add", "-A"])
        execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "bookings"])
        process.chdir(repo)
        const schema = { environmentSqlSchema: [table("accounts"), table("bookings"), table("schema_migrations"), table("users")] }

        mockGraphql(schema)
        expect(await run(["--json", "db", "tables", "--environment", "env_1"])).toBe(0)
        expect((JSON.parse(stdoutLines.join("")) as Array<{ name: string }>).map((entry) => entry.name)).toEqual(["bookings"])
        expect(stderrLines.join("")).toContain("3 starter (kernel) table(s) hidden; --all lists every table.")

        stdoutLines = []
        mockGraphql(schema)
        expect(await run(["--json", "db", "tables", "--environment", "env_1", "--all"])).toBe(0)
        expect((JSON.parse(stdoutLines.join("")) as unknown[]).length).toBe(4)
    })

    it("reads the tables a migration creates", () => {
        expect(
            createdTables('CREATE TABLE IF NOT EXISTS public.bookings (id text);\ncreate table "notes" (id text);\nALTER TABLE users ADD x int;'),
        ).toEqual(["bookings", "notes"])
    })
})
