import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"
import { findStarterBase, tarListingProblems, upgradeBranchName } from "../src/starterUpgrade.js"

// These tests shell out to git/tar; on a loaded CI runner that is wall-clock bound, so
// the default 5 s per-test timeout is too tight. Bound them generously instead.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/**
 * Review findings on `spaceboy kernel upgrade` (PR #80): a base found by
 * commit message alone deleted product work; untracked/ignored files,
 * nested repositories and hooks were not guarded; --dry-run wrote objects;
 * the archive was extracted without its own traversal checks.
 */

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"]

function sh(repo: string, args: string[]): string {
    return execFileSync("git", ["-C", repo, ...identity, ...args], { encoding: "utf8" })
}

function writeTree(dir: string, files: Record<string, string>): void {
    for (const [path, contents] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), contents)
    }
}

function contract(version: number): string {
    return `${JSON.stringify({ schema: "repobot.kernel-contract.v1", version, minCompatibleVersion: 1, surfacePaths: [] }, null, 4)}\n`
}

function starter(version: number, extra: Record<string, string> = {}): Record<string, string> {
    return {
        "kernel-contract.json": contract(version),
        ".repobot-template-ref": `rt-v${version}\n`,
        "README.md": "# Starter\n",
        "web/design-system/button.ts": `export const radius = ${version}\n`,
        ...extra,
    }
}

/** A checkout whose first commit is a new-style init commit (download only, tree recorded). */
function initProject(files: Record<string, string>, options: { legacy?: boolean; extraInInit?: Record<string, string> } = {}): string {
    const repo = join(scratch, "project")
    mkdirSync(repo, { recursive: true })
    execFileSync("git", ["-C", repo, "init", "--quiet", "--initial-branch=main"])
    writeTree(repo, { ...files, ...(options.extraInInit ?? {}) })
    sh(repo, ["add", "-A"])
    const tree = sh(repo, ["write-tree"]).trim()
    const message = options.legacy ? "Spaceboy project prj_old at main" : `Spaceboy project prj_old at main\n\nSpaceboy-Starter-Tree: ${tree}`
    sh(repo, ["commit", "--quiet", "-m", message])
    return repo
}

function commitAll(repo: string, message: string): void {
    sh(repo, ["add", "-A"])
    sh(repo, ["commit", "--quiet", "-m", message])
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

let archiveCount = 0
function mockStarter(build: (top: string) => void): void {
    archiveCount += 1
    const root = join(scratch, `archive-${archiveCount}`)
    const top = join(root, "owner-repo-abc1234")
    mkdirSync(top, { recursive: true })
    build(top)
    const tarball = join(scratch, `starter-${archiveCount}.tar.gz`)
    execFileSync("tar", ["-czf", tarball, "-C", root, "owner-repo-abc1234"])
    mockGraphql({ prepareStarterUpgrade: { projectId: "prj_x", ref: "main", branch: "spaceboy/starter/v9-x", contractVersion: 9, templateRef: "x", starterContractVersion: 8 } })
    mockGraphql({ createProjectSourceDownload: { url: "https://codeload.test/x", ref: "main", expiresAt: "2026-11-28T00:00:00Z" } })
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(createReadStream(tarball)) })
}

function mockStarterFiles(files: Record<string, string>): void {
    mockStarter((top) => writeTree(top, files))
}

function upgrade(repo: string, ...extra: string[]): Promise<number> {
    return runCli(["node", "spaceboy", "kernel", "upgrade", "--project", "prj_new", "--source", repo, ...extra])
}

/** Every file under .git with its content hash (a dry run must leave this unchanged). */
function gitDirSnapshot(repo: string): Map<string, string> {
    const snapshot = new Map<string, string>()
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name)
            if (entry.isDirectory()) {
                walk(path)
            } else {
                snapshot.set(path, createHash("sha256").update(readFileSync(path)).digest("hex") + statSync(path).size)
            }
        }
    }
    walk(join(repo, ".git"))
    return snapshot
}

beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "spaceboy-upgrade-safety-"))
    resetVersionWarningForTests()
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
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    rmSync(scratch, { recursive: true, force: true })
    delete process.env["SPACEBOY_CONFIG_PATH"]
    delete process.env["SPACEBOY_API_KEY"]
    delete process.env["SPACEBOY_API_URL"]
})

describe("kernel upgrade safety", () => {
    it("an upgrade landed by squash does not become the next base (product work is never deleted)", async () => {
        const repo = initProject(starter(8))
        writeTree(repo, { "src/product.ts": "export const product = true\n" })
        commitAll(repo, "product")
        mockStarterFiles(starter(9))
        expect(await upgrade(repo)).toBe(0)
        const upgradeBranch = sh(repo, ["symbolic-ref", "--short", "HEAD"]).trim()
        // Land it the way a hosting UI squashes: one commit, all messages.
        const messages = sh(repo, ["log", "--format=%B", `main..${upgradeBranch}`])
        sh(repo, ["switch", "--quiet", "main"])
        sh(repo, ["merge", "--squash", "--quiet", upgradeBranch])
        sh(repo, ["commit", "--quiet", "-m", `Upgrade (squashed)\n\n${messages}`])
        sh(repo, ["branch", "-D", upgradeBranch])

        mockStarterFiles(starter(10))
        stdoutLines.length = 0
        stderrLines.length = 0
        await upgrade(repo)

        expect(existsSync(join(repo, "src/product.ts"))).toBe(true)
        expect(sh(repo, ["ls-tree", "-r", "--name-only", "HEAD"])).toContain("src/product.ts")
    })

    it("a legacy init commit that already held product work is not trusted, and its deletions need a per-path opt-in", async () => {
        const repo = initProject(starter(8), { legacy: true, extraInInit: { "src/product.ts": "export const product = true\n" } })
        mockStarterFiles(starter(8))

        const withoutBase = await upgrade(repo)

        expect(withoutBase).toBe(2)
        expect(stderrLines.join("")).toContain("--base")
        expect(existsSync(join(repo, "src/product.ts"))).toBe(true)

        const init = sh(repo, ["rev-parse", "HEAD"]).trim()
        mockStarterFiles(starter(8))
        stdoutLines.length = 0
        stderrLines.length = 0
        const withBase = await upgrade(repo, "--base", init)

        expect(withBase).not.toBe(0)
        expect(stderrLines.join("") + stdoutLines.join("")).toContain("--allow-delete src/product.ts")
        expect(existsSync(join(repo, "src/product.ts"))).toBe(true)
        expect(sh(repo, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("main")
    })

    it("--dry-run leaves .git byte-for-byte unchanged (no loose objects)", async () => {
        const repo = initProject(starter(8))
        writeTree(repo, { "src/product.ts": "x\n" })
        commitAll(repo, "product")
        const before = gitDirSnapshot(repo)
        mockStarterFiles(starter(9, { "src/new-kernel.ts": "new\n" }))

        expect(await upgrade(repo, "--dry-run")).toBe(0)

        expect(gitDirSnapshot(repo)).toEqual(before)
    })

    it("never overwrites an ignored local file at a path the starter adds", async () => {
        const repo = initProject(starter(8, { ".gitignore": "local-config.json\n" }))
        writeFileSync(join(repo, "local-config.json"), "{\"mine\": true}\n")
        mockStarterFiles(starter(9, { ".gitignore": "local-config.json\n", "local-config.json": "{\"starter\": true}\n" }))

        const exitCode = await upgrade(repo)

        expect(exitCode).not.toBe(0)
        expect(readFileSync(join(repo, "local-config.json"), "utf8")).toBe("{\"mine\": true}\n")
        expect(stderrLines.join("") + stdoutLines.join("")).toContain("local-config.json")
    })

    it("skips an untracked nested repository with a note, and refuses to write into one", async () => {
        const repo = initProject(starter(8))
        const nested = join(repo, "render-service")
        mkdirSync(nested)
        execFileSync("git", ["-C", nested, "init", "--quiet"])
        writeFileSync(join(nested, "index.ts"), "render\n")
        mockStarterFiles(starter(9))

        expect(await upgrade(repo)).toBe(0)
        expect(stdoutLines.join("") + stderrLines.join("")).toContain("render-service")

        sh(repo, ["switch", "--quiet", "main"])
        mockStarterFiles(starter(9, { "render-service/index.ts": "starter's\n" }))
        stdoutLines.length = 0
        expect(await upgrade(repo, "--branch", "second")).not.toBe(0)
        expect(readFileSync(join(nested, "index.ts"), "utf8")).toBe("render\n")
    })

    it("runs no git hooks, including ones the starter brings in", async () => {
        const repo = initProject(starter(8))
        sh(repo, ["config", "core.hooksPath", ".hooks"])
        const marker = join(scratch, "hook-ran")
        const hook = `#!/bin/sh\ntouch "${marker}"\n`
        mockStarter((top) => {
            writeTree(top, starter(9, { ".hooks/post-merge": hook, ".hooks/pre-merge-commit": hook, ".hooks/commit-msg": hook }))
            for (const name of ["post-merge", "pre-merge-commit", "commit-msg"]) {
                chmodSync(join(top, ".hooks", name), 0o755)
            }
        })

        expect(await upgrade(repo)).toBe(0)

        expect(existsSync(marker)).toBe(false)
    })

    it("refuses a starter archive with a link leaving it", async () => {
        const repo = initProject(starter(8))
        mockStarter((top) => {
            writeTree(top, starter(9))
            symlinkSync("../../../../etc", join(top, "escape"))
        })

        const exitCode = await upgrade(repo)

        expect(exitCode).not.toBe(0)
        expect(stderrLines.join("")).toMatch(/unsafe|leaving/)
        expect(sh(repo, ["branch", "--list"]).trim()).toBe("* main")
    })

    it("checks the archive listing: absolute paths, .., hard links, links leaving the root, writes through a link", () => {
        const file = (name: string): string => `-rw-r--r--  0 0 0 1 Nov 27 12:00 ${name}`
        expect(tarListingProblems(["top/", "top/a.ts"], ["drwxr-xr-x  0 0 0 0 Nov 27 12:00 top/", file("top/a.ts")])).toEqual([])
        expect(tarListingProblems(["/etc/passwd"], [file("/etc/passwd")])[0]).toContain("absolute")
        expect(tarListingProblems(["top/../../x"], [file("top/../../x")])[0]).toContain("..")
        expect(tarListingProblems(["top/h"], ["hrw-r--r--  0 0 0 0 Nov 27 12:00 top/h link to top/a"])[0]).toContain("hard link")
        expect(tarListingProblems(["top/l"], ["lrwxr-xr-x  0 0 0 0 Nov 27 12:00 top/l -> ../../etc"])[0]).toContain("leaving")
        expect(tarListingProblems(["top/ok"], ["lrwxr-xr-x  0 0 0 0 Nov 27 12:00 top/ok -> docs/readme.md"])).toEqual([])
        expect(
            tarListingProblems(
                ["top/l", "top/l/x"],
                ["lrwxr-xr-x  0 0 0 0 Nov 27 12:00 top/l -> docs", file("top/l/x")],
            ),
        ).toEqual(["top/l/x: written through the link top/l"])
    })

    it("an explicit --base is verified only when it is a recorded, pristine starter commit", () => {
        const legacy = initProject(starter(8), { legacy: true })
        expect(findStarterBase(legacy, "HEAD")).toMatchObject({ source: "explicit", verified: false })
        rmSync(legacy, { recursive: true, force: true })
        const recorded = initProject(starter(8))
        expect(findStarterBase(recorded, "HEAD")).toMatchObject({ source: "explicit", verified: true })
        expect(findStarterBase(recorded)).toMatchObject({ source: "recorded", verified: true })
    })
})

describe("upgrade branch name", () => {
    it("is a valid git branch for a real stamp, a legacy SHA and hostile stamp text", () => {
        const commit = "0123456789abcdef0123456789abcdef01234567"
        expect(upgradeBranchName({ stamp: "rt-aafff779d8d0e320077e", contractVersion: 13 }, commit)).toBe(
            "spaceboy/starter-upgrade-v13-rt-aafff779d8d0e320077e",
        )
        const stamps = [
            "rt-aafff779d8d0e320077e",
            commit,
            null,
            "rt-../x",
            "rt-aaff..779d",
            "rt-aafff779d8d0e320077e.lock",
            "x.lock",
            "rt-a@{0}",
            "@{-1}",
            "a b\nc",
            "rt-aafff779d8d0e320077e.",
            "..",
        ]
        for (const stamp of stamps) {
            const branch = upgradeBranchName({ stamp, contractVersion: 13 }, commit)
            expect(branch, String(stamp)).toMatch(/^spaceboy\/starter-upgrade-v13-[A-Za-z0-9_-]+$/)
            execFileSync("git", ["check-ref-format", "--branch", branch], { stdio: "ignore" })
        }
    })
})
