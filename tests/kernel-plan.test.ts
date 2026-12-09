import { fetchAnsweringAdmission } from "./admissionCheck.js"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { compactAdoption, printInfoSummary, starterMovedLine } from "../src/commands/push.js"
import { runCli } from "../src/program.js"

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/**
 * `spaceboy kernel upgrade --plan` and the kernel-contract drift warnings,
 * on a project made from a contract v11 starter facing v13: kernel files it
 * never touched (apply on their own), one it edited apart from the kernel's
 * change (merges cleanly), one it edited on the same line (conflict), a
 * seed file, an addition and a removal.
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

const sha = (text: string): string => createHash("sha256").update(text).digest("hex")

function contract(version: number): string {
    return `${JSON.stringify({ schema: "repobot.kernel-contract.v1", version, minCompatibleVersion: 1, surfacePaths: [] }, null, 4)}\n`
}

/** A Services surface with its pristine manifest (the kernel owns what it lists). */
function services(files: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {}
    const manifest: Record<string, string> = {}
    for (const [relative, body] of Object.entries(files)) {
        out[`firebase/functions/src/Services/${relative}`] = body
        manifest[relative] = sha(body)
    }
    out["firebase/functions/src/Services/.pristine-manifest.json"] = `${JSON.stringify(manifest, null, 4)}\n`
    return out
}

const LOGIN_V11 = "export function LoginPage() {\n    const title = 'Sign in'\n    return title\n}\n"
const INDEX_V11 = "export * from './Auth'\nexport * from './Mail'\n\nexport const region = 'us-central1'\n"

const STARTER_V11: Record<string, string> = {
    "kernel-contract.json": contract(11),
    ".repobot-template-ref": "rt-11111111111111111111\n",
    "package.json": `${JSON.stringify({ name: "app", scripts: { "check:all": "true" } }, null, 2)}\n`,
    "scripts/kernel-seed-files.json": `${JSON.stringify({ files: { "firebase/functions/src/Services/Mail/AppMailTemplates.ts": "x" } }, null, 4)}\n`,
    "firebase/functions/src/index.ts": INDEX_V11,
    "web/app/src/View/Login/LoginPage.tsx": LOGIN_V11,
    "docs/retired.md": "old\n",
    ...services({
        "Identity/UserService.ts": "export const users = 1\n",
        "Payments/Checkout.ts": "export const checkout = 1\n",
        "Mail/AppMailTemplates.ts": "export const templates = {}\n",
    }),
}

const STARTER_V13: Record<string, string> = (() => {
    const files: Record<string, string> = { ...STARTER_V11 }
    delete files["docs/retired.md"]
    for (const key of Object.keys(files)) {
        if (key.startsWith("firebase/functions/src/Services/")) {
            delete files[key]
        }
    }
    return {
        ...files,
        "kernel-contract.json": contract(13),
        ".repobot-template-ref": "rt-13131313131313131313\n",
        // The kernel's change on the first line; the project edits the last.
        "firebase/functions/src/index.ts": INDEX_V11.replace("export * from './Auth'", "export * from './Auth/lazy'"),
        // The kernel's change on the line the project also edits.
        "web/app/src/View/Login/LoginPage.tsx": LOGIN_V11.replace("'Sign in'", "copy.signIn.title"),
        "docs/performance.md": "# Performance budget\n",
        ...services({
            "Identity/UserService.ts": "export const users = 2\n",
            "Payments/Checkout.ts": "export const checkout = 2\n",
            "Mail/AppMailTemplates.ts": "export const templates = {}\n",
            "Identity/TestPersonaSeed.ts": "export const personas = []\n",
        }),
    }
})()

/** The product: on v11, with its own edits to two starter files and its own code. */
function makeProject(): string {
    const repo = join(scratch, "project")
    mkdirSync(repo, { recursive: true })
    execFileSync("git", ["-C", repo, "init", "--quiet", "--initial-branch=main"])
    writeTree(repo, STARTER_V11)
    sh(repo, ["add", "-A"])
    const tree = sh(repo, ["write-tree"]).trim()
    sh(repo, ["commit", "--quiet", "-m", `Spaceboy project prj_dev at main\n\nSpaceboy-Starter-Tree: ${tree}`])
    writeTree(repo, {
        "firebase/functions/src/index.ts": INDEX_V11.replace("'us-central1'", "'europe-west1'") + "export * from './Reels'\n",
        "web/app/src/View/Login/LoginPage.tsx": LOGIN_V11.replace("'Sign in'", "'Make a film'"),
        "firebase/functions/src/Reels.ts": "export const reels = []\n",
    })
    sh(repo, ["add", "-A"])
    sh(repo, ["commit", "--quiet", "-m", "storefront: the product"])
    return repo
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

/** The server's answer to prepareStarterUpgrade: the starter it serves now, prepared in the project's repository. */
function mockPreparedStarter(): void {
    mockGraphql({
        prepareStarterUpgrade: {
            projectId: "prj_dev",
            ref: "c0ffee",
            branch: "spaceboy/starter/v13-131313131313-ffffffffffff",
            contractVersion: 13,
            templateRef: "rt-13131313131313131313",
            starterContractVersion: 11,
        },
    })
}

function mockStarterDownload(files: Record<string, string>): void {
    const root = join(scratch, "archive")
    writeTree(join(root, "owner-repo-abc1234"), files)
    const tarball = join(scratch, "starter.tar.gz")
    execFileSync("tar", ["-czf", tarball, "-C", root, "owner-repo-abc1234"])
    mockGraphql({ createProjectSourceDownload: { url: "https://codeload.test/x", ref: "c0ffee", expiresAt: "2026-12-02T00:05:00Z" } })
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(createReadStream(tarball)) })
}

beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "spaceboy-plan-test-"))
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
    vi.stubGlobal("fetch", fetchAnsweringAdmission(fetchMock))
    fetchMock.mockReset()
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete process.env["SPACEBOY_CONFIG_PATH"]
    delete process.env["SPACEBOY_API_KEY"]
    delete process.env["SPACEBOY_API_URL"]
    rmSync(scratch, { recursive: true, force: true })
})

describe("spaceboy kernel upgrade --plan", () => {
    it("lists each starter file by what the upgrade does to it, and changes nothing", async () => {
        const repo = makeProject()
        const before = sh(repo, ["rev-parse", "HEAD"]).trim()
        mockPreparedStarter()
        mockStarterDownload(STARTER_V13)

        // In place: the project's own id; the server prepares the starter it serves now.
        const exitCode = await runCli(["node", "spaceboy", "kernel", "upgrade", "--project", "prj_dev", "--source", repo, "--plan"])

        expect(exitCode).toBe(0)
        const out = stdoutLines.join("")
        expect(out).toContain("Kernel upgrade plan: contract v11 -> v13")
        expect(out).toContain(
            "10 starter file(s) change (2 added, 7 modified, 1 removed): 8 apply on their own, 1 merge cleanly, 1 conflict, 0 already current.",
        )
        expect(out).toContain("Conflicts (edited here and by the kernel; you resolve them) (1):")
        expect(out).toContain("  web/app/src/View/Login/LoginPage.tsx  [starter, modified, edited here]  -> edit it to keep both")
        expect(out).toContain("Merges cleanly (edited here and by the kernel; git combines both) (1):")
        expect(out).toContain("  firebase/functions/src/index.ts  [starter, modified, edited here]")
        expect(out).toContain("  firebase/functions/src/Services/Identity/UserService.ts  [kernel, modified]")
        expect(out).toContain("  firebase/functions/src/Services/Identity/TestPersonaSeed.ts  [kernel, added]")
        expect(out).toContain("  docs/retired.md  [starter, removed]")
        expect(out).toContain("  docs/performance.md  [starter, added]")
        // Unchanged between kernels: not part of the upgrade at all.
        expect(out).not.toContain("AppMailTemplates.ts")
        // The project's own files are never listed.
        expect(out).not.toContain("Reels.ts")
        expect(out).toContain("Extension-point feedback for the kernel (2)")
        expect(out).toContain("  firebase/functions/src/index.ts  [starter, merges this time]")
        expect(out).toContain("  web/app/src/View/Login/LoginPage.tsx  [starter, conflicts this time]")
        expect(out).toContain("Plan only: nothing was changed.")
        expect(sh(repo, ["rev-parse", "HEAD"]).trim()).toBe(before)
        expect(sh(repo, ["status", "--porcelain"])).toBe("")
        expect(sh(repo, ["branch", "--list"]).trim()).toBe("* main")
    })

    it("--json carries every file, the contract bump and the extension-point list", async () => {
        const repo = makeProject()
        // An older server, which cannot prepare the served starter: the CLI falls back to the project's own starter.
        fetchMock.mockResolvedValueOnce({
            status: 200,
            ok: true,
            headers: new Headers(),
            json: async () => ({ errors: [{ message: 'Cannot query field "prepareStarterUpgrade" on type "Mutation".' }] }),
        })
        mockGraphql({ repoAdoptions: [] })
        mockStarterDownload(STARTER_V13)

        const exitCode = await runCli(["node", "spaceboy", "--json", "kernel", "upgrade", "--project", "prj_prod", "--source", repo, "--plan"])

        expect(exitCode).toBe(0)
        const out = JSON.parse(stdoutLines.join("")) as {
            status: string
            contract: { from: number; to: number; checkout: number }
            files: { path: string; result: string; owner: string; project: string; kernelChange: string }[]
            extensionPointCandidates: string[]
        }
        expect(out.status).toBe("DRY_RUN")
        expect(out.contract).toEqual({ from: 11, to: 13, checkout: 11 })
        const byPath = new Map(out.files.map((file) => [file.path, file]))
        expect(byPath.get("firebase/functions/src/Services/Payments/Checkout.ts")).toMatchObject({ result: "applies", owner: "kernel", project: "unchanged" })
        expect(byPath.get("firebase/functions/src/index.ts")).toMatchObject({ result: "merges", project: "edited" })
        expect(byPath.get("web/app/src/View/Login/LoginPage.tsx")).toMatchObject({ result: "conflict" })
        expect(byPath.get("docs/retired.md")).toMatchObject({ result: "applies", kernelChange: "removed" })
        expect(byPath.get("kernel-contract.json")).toMatchObject({ result: "applies" })
        expect(out.extensionPointCandidates).toEqual(["firebase/functions/src/index.ts", "web/app/src/View/Login/LoginPage.tsx"])
    })

    it("the upgrade itself stops on the conflict on a new branch, with standard markers and the feedback list", async () => {
        const repo = makeProject()
        mockPreparedStarter()
        mockStarterDownload(STARTER_V13)

        const exitCode = await runCli(["node", "spaceboy", "kernel", "upgrade", "--project", "prj_dev", "--source", repo])

        expect(exitCode).toBe(1)
        const out = stdoutLines.join("")
        expect(out).toContain("The merge stopped on 1 conflict(s), on branch spaceboy/starter-upgrade-v13-rt-13131313131313131313")
        expect(out).toContain("Extension-point feedback for the kernel (2)")
        expect(sh(repo, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("spaceboy/starter-upgrade-v13-rt-13131313131313131313")
        expect(sh(repo, ["show", ":3:web/app/src/View/Login/LoginPage.tsx"])).toContain("copy.signIn.title")
        expect(sh(repo, ["diff"])).toContain("<<<<<<<")
    })
})

describe("kernel-contract drift warnings", () => {
    it("kernel status prints the contract standing and the server's warning", async () => {
        const repo = makeProject()
        mockGraphql({
            projectKernelStatus: {
                projectId: "prj_dev",
                vendoredKernelRef: "rt-11111111111111111111",
                currentKernelRef: "rt-13131313131313131313",
                upToDate: false,
                projectContractVersion: 11,
                currentContractVersion: 13,
                contractWarning: "This project is on kernel contract v11; a project created today (for example a separate production project) starts on v13 and refuses a v11 tree.",
            },
        })

        const exitCode = await runCli(["node", "spaceboy", "kernel", "status", "prj_dev", "--source", repo])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("contract: project v11, a new project requires v13 (behind)")
        expect(stderrLines.join("")).toContain("Warning: This project is on kernel contract v11")
    })

    it("kernel status still works against a server without the contract fields", async () => {
        mockGraphql({ projectKernelStatus: { projectId: "prj_dev", vendoredKernelRef: "a", currentKernelRef: "a", upToDate: true } })

        const exitCode = await runCli(["node", "spaceboy", "kernel", "status", "prj_dev", "--source", scratch])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("contract: project v?, a new project requires v?")
        expect(stderrLines.join("")).not.toContain("Warning:")
    })

    it("projects show adds the contract line and the warning", async () => {
        mockGraphql({ projects: { nodes: [{ id: "prj_dev", accountId: "acct_1", name: "storefront", environmentCount: 2, createdTime: "2026-11-20T00:00:00Z" }] } })
        mockGraphql({
            projectKernelStatus: {
                projectId: "prj_dev",
                vendoredKernelRef: "a",
                currentKernelRef: "b",
                upToDate: false,
                projectContractVersion: 11,
                currentContractVersion: 13,
                contractWarning: "This project is on kernel contract v11; a project created today starts on v13.",
            },
        })

        const exitCode = await runCli(["node", "spaceboy", "projects", "show", "prj_dev"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("Contract:      project v11, a new project requires v13 (behind)")
        expect(stderrLines.join("")).toContain("Warning: This project is on kernel contract v11")
    })

    it("kernel status and projects show print the moved starter baseline", async () => {
        const moved = {
            projectId: "prj_dev",
            vendoredKernelRef: "rt-13131313131313131313",
            currentKernelRef: "rt-13131313131313131313",
            upToDate: true,
            projectContractVersion: 13,
            currentContractVersion: 13,
            contractWarning: null,
            starterContractVersion: 13,
            starterRef: "c0ffee",
            starterMoves: [
                { adoptionId: "rad_2", fromContractVersion: 11, toContractVersion: 13, fromRef: "abc", toRef: "c0ffee", movedTime: "2026-12-02T10:00:00Z" },
            ],
        }
        mockGraphql({ projectKernelStatus: moved })
        expect(await runCli(["node", "spaceboy", "kernel", "status", "prj_dev", "--source", scratch])).toBe(0)
        expect(stdoutLines.join("")).toContain("starter:  v13, moved from v11 on 2026-12-02")

        // Same contract: what moved is the kernel publish.
        stdoutLines = []
        const sameContract = {
            ...moved,
            starterMoves: [
                {
                    adoptionId: "rad_3",
                    fromContractVersion: 13,
                    toContractVersion: 13,
                    fromRef: "c0ffee",
                    toRef: "beef",
                    fromTemplateRef: "rt-aafff779d8d0e320077e",
                    toTemplateRef: "rt-8bcf4e94a1b2c3d4e5f6",
                    movedTime: "2026-12-03T10:00:00Z",
                },
            ],
        }
        mockGraphql({ projectKernelStatus: sameContract })
        expect(await runCli(["node", "spaceboy", "kernel", "status", "prj_dev", "--source", scratch])).toBe(0)
        expect(stdoutLines.join("")).toContain("starter:  v13, kernel rt-8bcf4e94a1b2c3d4e5f6 (from rt-aafff779d8d0e320077e on 2026-12-03)")
        expect(stdoutLines.join("")).not.toContain("moved from v13")

        // Another contract keeps the version wording and adds the stamps.
        stdoutLines = []
        mockGraphql({
            projectKernelStatus: {
                ...moved,
                starterMoves: [{ ...moved.starterMoves[0], fromTemplateRef: "rt-aaaaaaaaaaaaaaaaaaaa", toTemplateRef: "rt-bbbbbbbbbbbbbbbbbbbb" }],
            },
        })
        expect(await runCli(["node", "spaceboy", "kernel", "status", "prj_dev", "--source", scratch])).toBe(0)
        expect(stdoutLines.join("")).toContain(
            "starter:  v13, moved from v11 on 2026-12-02 (kernel rt-aaaaaaaaaaaaaaaaaaaa \u2192 rt-bbbbbbbbbbbbbbbbbbbb)",
        )

        stdoutLines = []
        mockGraphql({ projects: { nodes: [{ id: "prj_dev", accountId: "acct_1", name: "storefront", environmentCount: 2, createdTime: "2026-11-20T00:00:00Z" }] } })
        mockGraphql({ projectKernelStatus: { ...moved, starterMoves: [] , starterContractVersion: 11 } })
        expect(await runCli(["node", "spaceboy", "projects", "show", "prj_dev"])).toBe(0)
        expect(stdoutLines.join("")).toContain("Starter:       v11 (the starter the project was created from)")
    })

    it("push says the starter baseline moved once the upgrade push is accepted", () => {
        expect(starterMovedLine({ status: "ACCEPTED", starterContractVersion: 13, starterPreviousContractVersion: 11 })).toContain(
            "Starter baseline moved v11 \u2192 v13",
        )
        expect(
            starterMovedLine({
                status: "ACCEPTED",
                starterContractVersion: 13,
                starterPreviousContractVersion: 13,
                starterPreviousTemplateRef: "rt-aafff779d8d0e320077e",
                starterTemplateRef: "rt-8bcf4e94a1b2c3d4e5f6",
            }),
        ).toContain("Starter kernel moved rt-aafff779d8d0e320077e \u2192 rt-8bcf4e94a1b2c3d4e5f6 (contract v13): later pushes")
        expect(
            starterMovedLine({
                status: "ACCEPTED",
                starterContractVersion: 13,
                starterPreviousContractVersion: 11,
                starterPreviousTemplateRef: "rt-aaaaaaaaaaaaaaaaaaaa",
                starterTemplateRef: "rt-bbbbbbbbbbbbbbbbbbbb",
            }),
        ).toContain("Starter baseline moved v11 \u2192 v13 (kernel rt-aaaaaaaaaaaaaaaaaaaa \u2192 rt-bbbbbbbbbbbbbbbbbbbb)")
        // A same-contract move with no stamps (older server) never reads "v13 -> v13".
        expect(starterMovedLine({ status: "ACCEPTED", starterContractVersion: 13, starterPreviousContractVersion: 13 })).toContain(
            "Starter kernel moved (contract v13)",
        )
        expect(starterMovedLine({ status: "ACCEPTED", starterContractVersion: null, starterPreviousContractVersion: null })).toBe(null)
        // Older servers do not send the fields.
        expect(starterMovedLine({ status: "ACCEPTED" })).toBe(null)
        expect(starterMovedLine({ status: "AWAITING_REVIEW", starterContractVersion: 13, starterPreviousContractVersion: 11 })).toBe(null)
    })

    it("push lists the behind-current notice in full instead of counting it", () => {
        const notice = {
            severity: "INFO",
            rule: "kernel.contract_behind_current",
            path: "kernel-contract.json",
            line: null,
            message: "This project is on kernel contract v11; a project created today starts on v13.",
        }
        const compact = compactAdoption({
            id: "rad_1",
            report: { findings: [notice], ruleCounts: [] },
        } as unknown as Parameters<typeof compactAdoption>[0])
        expect(compact.report!.notices).toEqual([notice])
        expect(compact.report!.infoFindingCounts).toEqual([])
    })

    describe("push output when the starter baseline did not move", () => {
        const notMoved = {
            severity: "INFO",
            rule: "kernel.starter_baseline_not_moved",
            path: ".repobot-template-ref",
            line: null,
            message:
                "The tree names the kernel the platform serves now (rt-8bcf4e94a1b2c3d4e5f6, a newer publish of contract v13), but the starter baseline did not move: its kernel-contract.json is not that kernel's. " +
                "The push is checked against the current starter, as before; run `spaceboy kernel upgrade` and push again to move it.",
        }
        const other = { severity: "INFO", rule: "secret.example", path: "a", line: null, message: "Unchanged from the project's template." }
        const adoption = (findings: unknown[], ruleCounts: { rule: string; count: number }[], extra: object = {}) =>
            ({
                id: "rad_9",
                projectId: "prj_dev",
                status: "ACCEPTED",
                starterContractVersion: null,
                report: { findings, ruleCounts },
                ...extra,
            }) as unknown as Parameters<typeof printInfoSummary>[0]

        it("prints the notice with its next step and does not claim nothing needs action", () => {
            printInfoSummary(adoption([notMoved, other], [{ rule: "secret.example", count: 1 }]))
            const text = stderrLines.join("")
            expect(text).toContain("Attention: The tree names the kernel the platform serves now")
            expect(text).toContain("run `spaceboy kernel upgrade` and push again")
            expect(text).not.toContain("none needing action")
            expect(text).toContain("the notice above needs your attention")
        })

        it("adds a next step when the server's note has none", () => {
            printInfoSummary(adoption([{ ...notMoved, message: "The starter baseline did not move: the template is unreadable." }], []))
            expect(stderrLines.join("")).toContain("Next: spaceboy kernel status --project prj_dev")
        })

        it("still names the notice when the stored findings were capped but the counts kept it", () => {
            printInfoSummary(
                adoption([other], [
                    { rule: "secret.example", count: 1 },
                    { rule: "kernel.starter_baseline_not_moved", count: 1 },
                ]),
            )
            const text = stderrLines.join("")
            expect(text).toContain("Attention: the preflight recorded kernel.starter_baseline_not_moved")
            expect(text).not.toContain("none needing action")
        })

        it("prints the restored notice and no moved line for a restored baseline", () => {
            const restored = {
                severity: "INFO",
                rule: "kernel.starter_baseline_restored",
                path: null,
                line: null,
                message: "The project's starter baseline commit (abc) was missing from its repository; the platform rebuilt it.",
            }
            printInfoSummary(adoption([restored, other], [], { starterContractVersion: 13, starterPreviousContractVersion: 13 }))
            const text = stderrLines.join("")
            expect(text).toContain("Attention: The project's starter baseline commit (abc) was missing")
            expect(text).not.toContain("Starter kernel moved")
            expect(text).not.toContain("none needing action")
        })

        it("keeps saying none needing action when there is nothing about the starter", () => {
            printInfoSummary(adoption([other], [{ rule: "secret.example", count: 1 }]))
            expect(stderrLines.join("")).toContain("none needing action")
        })
    })
})
