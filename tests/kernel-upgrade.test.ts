import { execFileSync } from "node:child_process"
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"
import {
    applyUpgrade,
    assertReadyForUpgrade,
    commitStarterTree,
    conflictGuidance,
    findStarterBase,
    planUpgrade,
    projectCheckCommands,
    staleRefreshStamps,
    starterCommitMessage,
    starterIdentityOfDir,
} from "../src/starterUpgrade.js"

// These tests shell out to git/tar; on a loaded CI runner that is wall-clock bound, so
// the default 5 s per-test timeout is too tight. Bound them generously instead.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/**
 * Fixture repos for `spaceboy kernel upgrade`: an old starter (contract v8)
 * downloaded by `spaceboy init`, a project built on it, and a new starter
 * (v9) with additions, edits and a deletion.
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

const OLD_STARTER: Record<string, string> = {
    "kernel-contract.json": contract(8),
    ".repobot-template-ref": "rt-old\n",
    "package.json": `${JSON.stringify({ name: "app", scripts: { "check:all": "true", test: "true" } }, null, 2)}\n`,
    "README.md": "# Starter\n\nRead AGENTS.md.\n",
    "web/design-system/button.ts": "export const radius = 4\n",
    "firebase/functions/src/auth.ts": "line 1\nline 2\nline 3\n",
    "docs/old.md": "obsolete\n",
}

/** v9: one edit, one addition, one deletion, and an edit to auth.ts line 2. */
function newStarter(authLine2 = "line 2 (v9 deny by default)"): Record<string, string> {
    const files = { ...OLD_STARTER }
    delete files["docs/old.md"]
    return {
        ...files,
        "kernel-contract.json": contract(9),
        ".repobot-template-ref": "rt-new\n",
        "web/design-system/button.ts": "export const radius = 6\n",
        "firebase/functions/src/Graphql/GraphqlAuthorization.ts": "export const denyByDefault = true\n",
        "firebase/functions/src/auth.ts": `line 1\n${authLine2}\nline 3\n`,
    }
}

/** A project checkout as `spaceboy init` leaves it, plus the owner's own work. */
function makeProject(options: { touchAuthLine2?: boolean } = {}): string {
    const repo = join(scratch, "project")
    mkdirSync(repo, { recursive: true })
    execFileSync("git", ["-C", repo, "init", "--quiet", "--initial-branch=main"])
    writeTree(repo, OLD_STARTER)
    sh(repo, ["add", "-A"])
    // As `spaceboy init` records it for a download into an empty folder.
    const tree = sh(repo, ["write-tree"]).trim()
    sh(repo, ["commit", "--quiet", "-m", `Spaceboy project prj_old at main\n\nSpaceboy-Starter-Tree: ${tree}`])
    writeTree(repo, {
        "README.md": "# invoicer\n\nRead AGENTS.md.\n",
        "firebase/functions/src/invoicer.ts": "export const render = true\n",
        ...(options.touchAuthLine2 ? { "firebase/functions/src/auth.ts": "line 1\nline 2 (invoicer rules)\nline 3\n" } : {}),
    })
    sh(repo, ["add", "-A"])
    sh(repo, ["commit", "--quiet", "-m", "invoicer: the product"])
    return repo
}

function starterDir(files: Record<string, string>, name = "starter"): string {
    const dir = join(scratch, name)
    writeTree(dir, files)
    return dir
}

function head(repo: string): string {
    return sh(repo, ["rev-parse", "HEAD"]).trim()
}

beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "spaceboy-upgrade-test-"))
})

afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
})

describe("starter upgrade: plan and merge", () => {
    it("finds the init commit as the base and plans the merge without touching the checkout", () => {
        const repo = makeProject()
        const before = head(repo)
        const base = findStarterBase(repo)
        expect(base).toMatchObject({ source: "recorded", verified: true })
        expect(sh(repo, ["log", "-1", "--format=%s", base.commit]).trim()).toBe("Spaceboy project prj_old at main")

        const to = starterIdentityOfDir(starterDir(newStarter()))
        expect(to).toEqual({ stamp: "rt-new", contractVersion: 9 })
        const starter = commitStarterTree(repo, join(scratch, "starter"), base.commit, starterCommitMessage("prj_new", to, "main"))
        const plan = planUpgrade(repo, base, starter.commit, to)

        expect(plan.from).toEqual({ stamp: "rt-old", contractVersion: 8 })
        expect(plan.conflicts).toEqual([])
        expect(plan.starterChanges).toEqual(
            expect.arrayContaining([
                { status: "A", path: "firebase/functions/src/Graphql/GraphqlAuthorization.ts" },
                { status: "D", path: "docs/old.md" },
                { status: "M", path: "kernel-contract.json" },
                { status: "M", path: "web/design-system/button.ts" },
            ]),
        )
        // The owner's README edit is not a starter change, so the merge leaves it alone.
        expect(plan.projectChanges.map((change) => change.path)).not.toContain("README.md")
        expect(head(repo)).toBe(before)
        expect(sh(repo, ["status", "--porcelain"])).toBe("")
        expect(sh(repo, ["branch", "--list"]).trim()).toBe("* main")
    })

    it("merges cleanly on a new branch, keeping the project's work, and the next upgrade finds its base", () => {
        const repo = makeProject()
        const base = findStarterBase(repo)
        const to = starterIdentityOfDir(starterDir(newStarter()))
        const starter = commitStarterTree(repo, join(scratch, "starter"), base.commit, starterCommitMessage("prj_new", to, "main"))
        const plan = planUpgrade(repo, base, starter.commit, to)

        const result = applyUpgrade(repo, plan, "spaceboy/starter-upgrade-v9")

        expect(result.conflicts).toEqual([])
        expect(result.previousBranch).toBe("main")
        expect(sh(repo, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("spaceboy/starter-upgrade-v9")
        expect(sh(repo, ["rev-parse", "HEAD^2"]).trim()).toBe(starter.commit)
        expect(JSON.parse(readFileSync(join(repo, "kernel-contract.json"), "utf8")).version).toBe(9)
        expect(readFileSync(join(repo, ".repobot-template-ref"), "utf8")).toBe("rt-new\n")
        expect(readFileSync(join(repo, "README.md"), "utf8")).toContain("# invoicer")
        expect(existsSync(join(repo, "firebase/functions/src/invoicer.ts"))).toBe(true)
        expect(existsSync(join(repo, "docs/old.md"))).toBe(false)
        expect(sh(repo, ["log", "-1", "--format=%s"]).trim()).toBe("Upgrade the Spaceboy starter to contract v9 (from v8)")
        // main is untouched: the owner merges the branch after review.
        expect(sh(repo, ["show", "main:kernel-contract.json"])).toContain('"version": 8')

        const next = findStarterBase(repo)
        expect(next).toMatchObject({ source: "recorded", verified: true, commit: starter.commit })
    })

    it("stops on conflicts, file by file, with the merge left in progress on the new branch", () => {
        const repo = makeProject({ touchAuthLine2: true })
        const base = findStarterBase(repo)
        const to = starterIdentityOfDir(starterDir(newStarter()))
        const starter = commitStarterTree(repo, join(scratch, "starter"), base.commit, starterCommitMessage("prj_new", to, "main"))
        const plan = planUpgrade(repo, base, starter.commit, to)
        expect(plan.conflicts).toEqual(["firebase/functions/src/auth.ts"])

        const result = applyUpgrade(repo, plan, "spaceboy/starter-upgrade-v9")

        expect(result.commit).toBeNull()
        expect(result.conflicts).toEqual(["firebase/functions/src/auth.ts"])
        expect(readFileSync(join(repo, "firebase/functions/src/auth.ts"), "utf8")).toContain("<<<<<<<")
        expect(sh(repo, ["show", "main:firebase/functions/src/auth.ts"])).toContain("invoicer rules")
    })

    it("resolves an add/add conflict on a listed seed file to the app's copy and commits", () => {
        const repo = makeProject()
        // The app adds the file itself (the kernel delivered it after the base).
        writeTree(repo, { "Services/Live/LiveTopics.ts": "export const topics = ['app']\n" })
        sh(repo, ["add", "-A"])
        sh(repo, ["commit", "--quiet", "-m", "app edits seed"])
        const base = findStarterBase(repo)
        const files = {
            ...newStarter(),
            "Services/Live/LiveTopics.ts": "export const topics = ['kernel']\n",
            "scripts/kernel-seed-files.json": JSON.stringify({ files: { "Services/Live/LiveTopics.ts": {} } }),
        }
        const to = starterIdentityOfDir(starterDir(files))
        const starter = commitStarterTree(repo, join(scratch, "starter"), base.commit, starterCommitMessage("prj_new", to, "main"))
        const plan = planUpgrade(repo, base, starter.commit, to)
        expect(plan.conflicts).toEqual(["Services/Live/LiveTopics.ts"])

        const result = applyUpgrade(repo, plan, "spaceboy/starter-upgrade-v9")

        expect(result.keptOurs).toEqual(["Services/Live/LiveTopics.ts"])
        expect(result.conflicts).toEqual([])
        expect(result.commit).not.toBeNull()
        expect(readFileSync(join(repo, "Services/Live/LiveTopics.ts"), "utf8")).toBe("export const topics = ['app']\n")
        expect(readFileSync(join(repo, "web/design-system/button.ts"), "utf8")).toContain("radius = 6")
    })

    it("leaves an unlisted add/add conflict to the owner, with guidance naming the likely cause", () => {
        const repo = makeProject()
        writeTree(repo, { "Services/Other.ts": "app\n" })
        sh(repo, ["add", "-A"])
        sh(repo, ["commit", "--quiet", "-m", "app adds file"])
        const base = findStarterBase(repo)
        const to = starterIdentityOfDir(starterDir({ ...newStarter(), "Services/Other.ts": "kernel\n" }))
        const starter = commitStarterTree(repo, join(scratch, "starter"), base.commit, starterCommitMessage("prj_new", to, "main"))
        const result = applyUpgrade(repo, planUpgrade(repo, base, starter.commit, to), "spaceboy/starter-upgrade-v9")

        expect(result.keptOurs).toEqual([])
        expect(result.conflicts).toEqual(["Services/Other.ts"])
        expect(result.addAddConflicts).toEqual(["Services/Other.ts"])
        expect(conflictGuidance("Services/Other.ts", true)).toMatch(/both sides added.*kernel refresh/)
    })

    it("flags a checkout whose kernel refresh stamp differs from the target's", () => {
        const repo = makeProject()
        writeTree(repo, { "web/.kernel-refresh-ref": "aaa\n" })
        sh(repo, ["add", "-A"])
        sh(repo, ["commit", "--quiet", "-m", "stamp"])
        const base = findStarterBase(repo)
        const stamped = (ref: string) => starterIdentityOfDir(starterDir({ ...newStarter(), "web/.kernel-refresh-ref": `${ref}\n` }, `s-${ref}`))
        const send = (ref: string) => {
            const to = stamped(ref)
            return commitStarterTree(repo, join(scratch, `s-${ref}`), base.commit, starterCommitMessage("prj_new", to, "main"))
        }
        expect(staleRefreshStamps(repo, send("bbb").commit)).toEqual(["web/.kernel-refresh-ref"])
        expect(staleRefreshStamps(repo, send("aaa").commit)).toEqual([])
    })

    it("refuses uncommitted changes to tracked files; untracked files are checked by the plan instead", () => {
        const repo = makeProject()
        writeFileSync(join(repo, "README.md"), "edited\n")
        expect(() => assertReadyForUpgrade(repo)).toThrow(/uncommitted change\(s\) to tracked files.*README\.md.*clean tree/)
        sh(repo, ["checkout", "--", "README.md"])
        writeFileSync(join(repo, "new.txt"), "x\n")
        expect(() => assertReadyForUpgrade(repo)).not.toThrow()
    })

    it("refuses an existing branch instead of overwriting it", () => {
        const repo = makeProject()
        sh(repo, ["branch", "spaceboy/starter-upgrade-v9"])
        const base = findStarterBase(repo)
        const to = starterIdentityOfDir(starterDir(newStarter()))
        const starter = commitStarterTree(repo, join(scratch, "starter"), base.commit, "starter")
        const plan = planUpgrade(repo, base, starter.commit, to)
        expect(() => applyUpgrade(repo, plan, "spaceboy/starter-upgrade-v9")).toThrow(/already exists/)
        expect(sh(repo, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("main")
    })

    it("asks for --base when history has no starter commit, and checks --base is an ancestor", () => {
        const repo = join(scratch, "bare-history")
        mkdirSync(repo)
        execFileSync("git", ["-C", repo, "init", "--quiet", "--initial-branch=main"])
        writeTree(repo, OLD_STARTER)
        sh(repo, ["add", "-A"])
        sh(repo, ["commit", "--quiet", "-m", "first"])
        const first = head(repo)
        expect(() => findStarterBase(repo)).toThrow(/Pass --base <commit>/)
        expect(findStarterBase(repo, first)).toMatchObject({ source: "explicit", commit: first })
        expect(() => findStarterBase(repo, "nope")).toThrow(/not a commit/)
    })

    it("guides each kind of conflicted file", () => {
        expect(conflictGuidance("package-lock.json")).toMatch(/--theirs.*npm install/)
        expect(conflictGuidance("kernel-contract.json")).toMatch(/--theirs/)
        expect(conflictGuidance("web/design-system/src/button.ts")).toMatch(/pristine.*repobot\.theme\.json/)
        expect(conflictGuidance("firebase/functions/migrations/0042_x.sql")).toMatch(/never rewrite/)
        expect(conflictGuidance("repobot.deploy.json")).toMatch(/keep your entries/)
        expect(conflictGuidance("src/app.ts")).toMatch(/conflict markers/)
    })

    it("points to the project's own checks", () => {
        const repo = makeProject()
        expect(projectCheckCommands(repo)).toEqual(["npm install", "npm run check:all", "npm test"])
    })
})

describe("spaceboy kernel upgrade (command)", () => {
    function mockGraphql(data: unknown): void {
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
    }

    function body(callIndex: number): { query: string; variables: { input: Record<string, unknown> } } {
        return JSON.parse((fetchMock.mock.calls[callIndex]![1] as { body: string }).body)
    }

    /** The project's starter as GitHub serves it: a tarball with one top-level folder. */
    function mockStarterDownload(files: Record<string, string>): void {
        const root = join(scratch, "archive")
        writeTree(join(root, "owner-repo-abc1234"), files)
        const tarball = join(scratch, "starter.tar.gz")
        execFileSync("tar", ["-czf", tarball, "-C", root, "owner-repo-abc1234"])
        mockGraphql({ createProjectSourceDownload: { url: "https://codeload.test/x", ref: "a1b2c3", expiresAt: "2026-11-27T00:05:00Z" } })
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(createReadStream(tarball)) })
    }

    beforeEach(() => {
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
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("against an older server, --dry-run downloads the starter at the first accepted adoption's parent and changes nothing", async () => {
        const repo = makeProject({ touchAuthLine2: true })
        const before = head(repo)
        fetchMock.mockResolvedValueOnce({
            status: 200,
            ok: true,
            headers: new Headers(),
            json: async () => ({ errors: [{ message: 'Cannot query field "prepareStarterUpgrade" on type "Mutation".' }] }),
        })
        mockGraphql({
            repoAdoptions: [
                { id: "rad_2", status: "ACCEPTED", parentSha: "later", createdTime: "2026-11-27T02:00:00Z" },
                { id: "rad_1", status: "ACCEPTED", parentSha: "a1b2c3", createdTime: "2026-11-27T01:00:00Z" },
                { id: "rad_0", status: "CANCELLED", parentSha: null, createdTime: "2026-11-27T00:00:00Z" },
            ],
        })
        mockStarterDownload(newStarter())

        const exitCode = await runCli(["node", "spaceboy", "--json", "kernel", "upgrade", "--project", "prj_new", "--source", repo, "--dry-run"])

        expect(exitCode).toBe(0)
        expect(body(2).variables.input).toEqual({ projectId: "prj_new", ref: "a1b2c3" })
        const out = JSON.parse(stdoutLines.join(""))
        expect(out).toMatchObject({
            status: "DRY_RUN",
            branch: "spaceboy/starter-upgrade-v9-rt-new",
            from: { contractVersion: 8 },
            to: { contractVersion: 9, stamp: "rt-new" },
            conflicts: ["firebase/functions/src/auth.ts"],
        })
        expect(head(repo)).toBe(before)
        expect(sh(repo, ["status", "--porcelain"])).toBe("")
        expect(sh(repo, ["branch", "--list"]).trim()).toBe("* main")
    })

    it("merges on a new branch and prints the next steps", async () => {
        const repo = makeProject()
        mockGraphql({ prepareStarterUpgrade: { projectId: "prj_new", ref: "a1b2c3", branch: "spaceboy/starter/v9-rt-new", contractVersion: 9, templateRef: "rt-new", starterContractVersion: 8 } })
        mockStarterDownload(newStarter())

        const exitCode = await runCli(["node", "spaceboy", "kernel", "upgrade", "--project", "prj_new", "--source", repo])

        expect(exitCode).toBe(0)
        // The served starter the server prepared, downloaded by its commit.
        expect(body(0).query).toContain("prepareStarterUpgrade")
        expect(body(1).variables.input).toEqual({ projectId: "prj_new", ref: "a1b2c3" })
        const out = stdoutLines.join("")
        expect(out).toContain("contract v8, stamp rt-old  ->  contract v9, stamp rt-new")
        expect(out).toContain("npm run check:all")
        expect(out).toContain("spaceboy push")
        expect(sh(repo, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("spaceboy/starter-upgrade-v9-rt-new")
        expect(JSON.parse(readFileSync(join(repo, "kernel-contract.json"), "utf8")).version).toBe(9)
    })

    it("reports conflicts with guidance and exits 1", async () => {
        const repo = makeProject({ touchAuthLine2: true })
        mockGraphql({ prepareStarterUpgrade: { projectId: "prj_new", ref: "a1b2c3", branch: "spaceboy/starter/v9-rt-new", contractVersion: 9, templateRef: "rt-new", starterContractVersion: 8 } })
        mockStarterDownload(newStarter())

        const exitCode = await runCli(["node", "spaceboy", "kernel", "upgrade", "--project", "prj_new", "--source", repo])

        expect(exitCode).toBe(1)
        const out = stdoutLines.join("")
        expect(out).toContain("The merge stopped on 1 conflict(s)")
        expect(out).toContain("firebase/functions/src/auth.ts")
        expect(out).toContain("git merge --abort && git switch main")
        expect(stderrLines.join("")).toContain("nothing was committed")
    })

    it("says so when the checkout is already on the project's starter", async () => {
        const repo = makeProject()
        mockGraphql({ prepareStarterUpgrade: { projectId: "prj_new", ref: "a1b2c3", branch: "spaceboy/starter/v9-rt-new", contractVersion: 9, templateRef: "rt-new", starterContractVersion: 8 } })
        mockStarterDownload(OLD_STARTER)

        const exitCode = await runCli(["node", "spaceboy", "--json", "kernel", "upgrade", "--project", "prj_old", "--source", repo])

        expect(exitCode).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ status: "UP_TO_DATE" })
        expect(sh(repo, ["branch", "--list"]).trim()).toBe("* main")
    })

    it("refuses a dirty tree before calling the API", async () => {
        const repo = makeProject()
        writeFileSync(join(repo, "README.md"), "edited\n")

        const exitCode = await runCli(["node", "spaceboy", "kernel", "upgrade", "--project", "prj_new", "--source", repo])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain("clean tree")
    })
})
