import { spawnSync } from "node:child_process"
import { createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "./errors.js"

/**
 * `spaceboy kernel upgrade`: bring a project checkout onto the starter
 * ("kernel") its Spaceboy project requires, as an ordinary three-way merge
 * the owner can review.
 *
 * The three trees:
 * - BASE: the unmodified starter the checkout was built from. Only a
 *   VERIFIED base is used on its own: a commit carrying a
 *   `Spaceboy-Starter-Tree: <tree id>` trailer whose tree IS that id (the
 *   starter commit of an earlier upgrade, or the commit `spaceboy init`
 *   made from a download into an empty folder). A message alone proves
 *   nothing: a squashed, rebased or cherry-picked upgrade carries the
 *   trailer on a commit that also holds the owner's work, and using it as
 *   the base would delete that work without a conflict. Otherwise the
 *   owner names the base (`--base`), and every path the merge would delete
 *   needs its own `--allow-delete <path>`.
 * - OURS: HEAD.
 * - THEIRS: the starter the project's preflight compares against,
 *   downloaded by the caller and committed here as a child of BASE.
 *
 * Safety: every git command runs with hooks disabled; nothing is written
 * over an untracked or ignored file, or inside a nested repository or
 * submodule; the archive is checked for path traversal before extraction;
 * `--dry-run` writes objects only to a scratch object directory.
 */

/** Trailer naming the tree of a pristine starter commit (written by init and by upgrades). */
export const STARTER_TREE_TRAILER = "Spaceboy-Starter-Tree"
/** Subject prefix of the commit `spaceboy init` makes from a download. */
const INIT_SUBJECT_PATTERN = "^Spaceboy project prj_"
const TEMPLATE_REF_FILE = ".repobot-template-ref"
const CONTRACT_FILE = "kernel-contract.json"
const NEUTRAL_IDENTITY = ["-c", "user.name=Spaceboy CLI", "-c", "user.email=cli@users.noreply.spaceboy.ai"]
/** Nothing the starter carries (hooks, husky, lefthook) runs during an upgrade. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"]

export function git(
    repo: string,
    args: string[],
    options: { env?: NodeJS.ProcessEnv; allowFailure?: boolean } = {},
): { status: number; stdout: string; stderr: string } {
    const result = spawnSync("git", ["--no-optional-locks", "-C", repo, ...NO_HOOKS, ...args], {
        encoding: "utf8",
        env: options.env ?? process.env,
        maxBuffer: 256 * 1024 * 1024,
    })
    if (result.error) {
        throw new CliError(`git is needed on PATH: ${result.error.message}`, EXIT_FAILURE)
    }
    const status = result.status ?? 1
    if (status !== 0 && options.allowFailure !== true) {
        throw new CliError(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`, EXIT_FAILURE)
    }
    return { status, stdout: result.stdout, stderr: result.stderr }
}

function identityArgs(repo: string): string[] {
    const email = git(repo, ["config", "user.email"], { allowFailure: true }).stdout.trim()
    return email === "" ? NEUTRAL_IDENTITY : []
}

/**
 * An environment whose new git objects go to a scratch directory (the
 * repository's own objects stay readable as an alternate), so a dry run
 * leaves `.git` byte-for-byte unchanged. `cleanup` removes the scratch.
 */
export function scratchObjectEnv(repo: string): { env: NodeJS.ProcessEnv; cleanup: () => void } {
    const objects = git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).stdout.trim()
    const scratch = mkdtempSync(join(tmpdir(), "spaceboy-upgrade-objects-"))
    return {
        env: { ...process.env, GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects },
        cleanup: () => rmSync(scratch, { recursive: true, force: true }),
    }
}

/** A file's contents at a revision, or null when the revision has no such file. */
export function readFileAt(repo: string, rev: string, path: string, env?: NodeJS.ProcessEnv): string | null {
    const result = git(repo, ["show", `${rev}:${path}`], { allowFailure: true, env })
    return result.status === 0 ? result.stdout : null
}

/** The `version` of a kernel-contract.json, or null when absent or unreadable. */
export function contractVersion(raw: string | null): number | null {
    if (raw === null) {
        return null
    }
    try {
        const parsed = JSON.parse(raw) as { version?: unknown }
        return typeof parsed.version === "number" && Number.isInteger(parsed.version) ? parsed.version : null
    } catch {
        return null
    }
}

/** What a tree says about its starter: the stamp and the contract version. */
export interface StarterIdentity {
    stamp: string | null
    contractVersion: number | null
}

export function starterIdentityAt(repo: string, rev: string, env?: NodeJS.ProcessEnv): StarterIdentity {
    return {
        stamp: readFileAt(repo, rev, TEMPLATE_REF_FILE, env)?.trim() || null,
        contractVersion: contractVersion(readFileAt(repo, rev, CONTRACT_FILE, env)),
    }
}

export function starterIdentityOfDir(dir: string): StarterIdentity {
    const read = (name: string): string | null => {
        const path = join(dir, name)
        return existsSync(path) ? readFileSync(path, "utf8") : null
    }
    return { stamp: read(TEMPLATE_REF_FILE)?.trim() || null, contractVersion: contractVersion(read(CONTRACT_FILE)) }
}

/**
 * Refuses unless `repo` is a git checkout with a commit, no uncommitted
 * changes to tracked files, and no merge, rebase or cherry-pick in
 * progress. Untracked files are allowed (a nested repository such as a
 * separate service usually is one); the plan refuses any the starter would
 * overwrite.
 */
export function assertReadyForUpgrade(repo: string): void {
    if (git(repo, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true }).status !== 0) {
        throw new CliError(`${repo} is not a git checkout. Run it inside your project folder, or pass --source.`, EXIT_USAGE)
    }
    if (git(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowFailure: true }).status !== 0) {
        throw new CliError(`${repo} has no commits yet; commit your project first.`, EXIT_USAGE)
    }
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"]) {
        if (git(repo, ["rev-parse", "--verify", "--quiet", marker], { allowFailure: true }).status === 0) {
            throw new CliError(
                `A git operation is in progress in ${repo} (${marker} exists). Finish or abort it first (for a merge: git merge --abort).`,
                EXIT_USAGE,
            )
        }
    }
    const changed = git(repo, ["status", "--porcelain", "--untracked-files=no"]).stdout.split("\n").filter((line) => line.trim() !== "")
    if (changed.length > 0) {
        throw new CliError(
            `The working tree has ${changed.length} uncommitted change(s) to tracked files (first: ${changed[0]!.slice(3)}). ` +
                `The upgrade only runs on a clean tree: commit them or stash them (git stash), then run it again.`,
            EXIT_USAGE,
        )
    }
}

export type BaseSource = "explicit" | "recorded"

export interface StarterBase {
    commit: string
    source: BaseSource
    /** The commit's tree is exactly the starter tree it records. */
    verified: boolean
    /** One line saying which commit and why. */
    description: string
    /** Recorded starter commits skipped because their tree is not the recorded one. */
    skipped: string[]
}

function subjectOf(repo: string, commit: string): string {
    return git(repo, ["log", "-1", "--format=%s", commit]).stdout.trim()
}

function isAncestor(repo: string, ancestor: string, of: string): boolean {
    return git(repo, ["merge-base", "--is-ancestor", ancestor, of], { allowFailure: true }).status === 0
}

interface RecordedStarter {
    commit: string
    tree: string
    recorded: string[]
}

/** Commits in HEAD's history with a starter-tree trailer, newest first. */
function recordedStarterCommits(repo: string): RecordedStarter[] {
    const format = `%H%x1f%T%x1f%(trailers:key=${STARTER_TREE_TRAILER},valueonly,separator=%x2c)%x1e`
    return git(repo, ["log", "HEAD", `--format=${format}`, `--grep=^${STARTER_TREE_TRAILER}: `])
        .stdout.split("\x1e")
        .map((record) => record.trim())
        .filter(Boolean)
        .map((record) => {
            const [commit = "", tree = "", recorded = ""] = record.split("\x1f")
            return { commit, tree, recorded: recorded.split(",").map((value) => value.trim()).filter(Boolean) }
        })
}

function isPristine(entry: RecordedStarter): boolean {
    return entry.recorded.length === 1 && entry.recorded[0] === entry.tree
}

/**
 * The unmodified starter tree HEAD was built from: the newest commit whose
 * tree is the starter tree it records, or `--base` (verified only if it is
 * such a commit). Refuses, with the way out, when none is verifiable.
 */
export function findStarterBase(repo: string, explicit?: string): StarterBase {
    const recorded = recordedStarterCommits(repo)
    if (explicit !== undefined) {
        const resolved = git(repo, ["rev-parse", "--verify", "--quiet", `${explicit}^{commit}`], { allowFailure: true })
        if (resolved.status !== 0) {
            throw new CliError(`--base ${explicit} is not a commit in this repository.`, EXIT_USAGE)
        }
        const commit = resolved.stdout.trim()
        if (!isAncestor(repo, commit, "HEAD")) {
            throw new CliError(
                `--base ${explicit} is not an ancestor of HEAD; pass the commit in this branch's history that holds the unmodified starter you began from.`,
                EXIT_USAGE,
            )
        }
        const verified = recorded.some((entry) => entry.commit === commit && isPristine(entry))
        return {
            commit,
            source: "explicit",
            verified,
            description: `${commit.slice(0, 12)} (--base${verified ? ", a recorded starter tree" : ", not verifiable as a pristine starter"}): ${subjectOf(repo, commit)}`,
            skipped: [],
        }
    }
    const skipped: string[] = []
    for (const entry of recorded) {
        if (isPristine(entry)) {
            return {
                commit: entry.commit,
                source: "recorded",
                verified: true,
                description: `${entry.commit.slice(0, 12)}, a recorded starter tree: ${subjectOf(repo, entry.commit)}`,
                skipped,
            }
        }
        skipped.push(entry.commit)
    }
    const legacyInit = git(repo, ["log", "HEAD", "--reverse", "--format=%H", `--grep=${INIT_SUBJECT_PATTERN}`]).stdout.trim().split("\n").filter(Boolean)[0]
    const lines = ["Could not find a verifiable starter base in this checkout's history."]
    if (skipped.length > 0) {
        lines.push(
            `${skipped.length} commit(s) name a starter tree but hold other changes too (an upgrade that was squashed, rebased or cherry-picked): ` +
                `${skipped.map((commit) => commit.slice(0, 12)).join(", ")}. They are not used: as a base they would delete your work.`,
        )
    }
    if (legacyInit !== undefined) {
        lines.push(
            `The \`spaceboy init\` commit ${legacyInit.slice(0, 12)} predates recorded starter trees. If it holds only the downloaded starter ` +
                `(check: git show --stat ${legacyInit.slice(0, 12)}), pass --base ${legacyInit.slice(0, 12)}.`,
        )
    } else {
        lines.push("Pass --base <commit>: the commit in this branch's history that holds the unmodified starter you began from.")
    }
    lines.push("With an unverifiable --base, every file the merge would delete has to be allowed one by one (--allow-delete <path>).")
    throw new CliError(lines.join(" "), EXIT_USAGE)
}

/**
 * Commits the extracted starter tree in `dir` as a child of `parent`
 * without touching the working tree or the index (a private index file is
 * used). Every file of the download is added, even ones the project's
 * ignore rules would skip: the download holds exactly the starter's
 * committed files. The message records the tree id as a trailer.
 */
export function commitStarterTree(
    repo: string,
    dir: string,
    parent: string,
    message: string,
    env: NodeJS.ProcessEnv = process.env,
): { commit: string; tree: string } {
    const scratch = mkdtempSync(join(tmpdir(), "spaceboy-upgrade-index-"))
    try {
        const indexEnv = { ...env, GIT_INDEX_FILE: join(scratch, "index") }
        git(repo, [`--work-tree=${dir}`, "add", "--all", "--force", "."], { env: indexEnv })
        const tree = git(repo, ["write-tree"], { env: indexEnv }).stdout.trim()
        const fullMessage = `${message}\n\n${STARTER_TREE_TRAILER}: ${tree}`
        const commit = git(repo, [...identityArgs(repo), "commit-tree", tree, "-p", parent, "-m", fullMessage], { env }).stdout.trim()
        return { commit, tree }
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}

export interface FileChange {
    /** git's name-status letter: A, M, D, T (renames are off). */
    status: string
    path: string
}

/** A path the upgrade refuses to touch, and why. */
export interface UpgradeBlocker {
    path: string
    reason: string
}

/** What happens to one file the starter changed, as `kernel upgrade --plan` lists it. */
export interface UpgradeFile {
    path: string
    /** What the starter did to it between the base and the new starter. */
    kernelChange: "added" | "modified" | "removed"
    /** What this project did to it since the base: unchanged, edited (or created, for a starter addition), or deleted. */
    project: "unchanged" | "edited" | "deleted"
    /**
     * applies: unchanged here, so the starter's version lands as is;
     * merges: edited here too, and git combines both cleanly;
     * conflict: edited here too, resolved by hand (standard markers);
     * current: this project already has the starter's version.
     */
    result: "applies" | "merges" | "conflict" | "current"
    /**
     * kernel: listed in a kernel surface's .pristine-manifest.json;
     * seed: an app-owned starter file (scripts/kernel-seed-files.json);
     * starter: any other file the starter ships.
     */
    owner: "kernel" | "seed" | "starter"
}

export interface UpgradePlan {
    base: StarterBase
    from: StarterIdentity
    to: StarterIdentity
    head: StarterIdentity
    starterCommit: string
    /** What the starter changed between BASE and the new starter. */
    starterChanges: FileChange[]
    /** Files the merge cannot combine on its own (empty: a clean merge). */
    conflicts: string[]
    /** Files the merge changes in the checkout (HEAD vs the merged tree). */
    projectChanges: FileChange[]
    /** Reasons the merge must not run; empty when it may. */
    blockers: UpgradeBlocker[]
    /** Things the owner should know that do not stop the merge. */
    notes: string[]
    /** Every file the starter changed, with what the upgrade does to it. */
    files: UpgradeFile[]
    /**
     * Starter files this project edited that the starter changed again:
     * each costs a merge on every upgrade, so each is a place the kernel
     * may need an extension point (feedback for the kernel, not a task).
     */
    extensionPointCandidates: UpgradeFile[]
}

function nameStatus(repo: string, from: string, to: string, env?: NodeJS.ProcessEnv): FileChange[] {
    const fields = git(repo, ["diff", "--no-renames", "--name-status", "-z", from, to], { env }).stdout.split("\0")
    const changes: FileChange[] = []
    for (let index = 0; index + 1 < fields.length; index += 2) {
        if (fields[index] !== "") {
            changes.push({ status: fields[index]!.charAt(0), path: fields[index + 1]! })
        }
    }
    return changes
}

function requireMergeTree(repo: string): void {
    const version = git(repo, ["--version"]).stdout.match(/(\d+)\.(\d+)/)
    const major = Number(version?.[1] ?? 0)
    const minor = Number(version?.[2] ?? 0)
    if (major < 2 || (major === 2 && minor < 38)) {
        throw new CliError(`spaceboy kernel upgrade needs git 2.38 or newer (found ${version?.[0] ?? "unknown"}).`, EXIT_FAILURE)
    }
}

/** Submodule paths (gitlinks) in HEAD. */
function gitlinks(repo: string): string[] {
    return git(repo, ["ls-tree", "-r", "-z", "HEAD"])
        .stdout.split("\0")
        .filter((line) => line.startsWith("160000 "))
        .map((line) => line.slice(line.indexOf("\t") + 1))
}

/** The nearest directory above `path` (inside the repo, not the root) holding its own `.git`. */
function nestedRepositoryOf(repo: string, path: string): string | undefined {
    const parts = path.split("/")
    for (let length = 1; length < parts.length; length += 1) {
        const prefix = parts.slice(0, length).join("/")
        if (existsSync(join(repo, prefix, ".git"))) {
            return prefix
        }
    }
    return undefined
}

function existsInWorkTree(repo: string, path: string): boolean {
    try {
        lstatSync(join(repo, path))
        return true
    } catch {
        return false
    }
}

/** Untracked nested repositories (left alone; said once). */
function untrackedNestedRepositories(repo: string): string[] {
    return git(repo, ["status", "--porcelain", "-z", "--untracked-files=normal"])
        .stdout.split("\0")
        .filter((entry) => entry.startsWith("?? ") && entry.endsWith("/"))
        .map((entry) => entry.slice(3, -1))
        .filter((dir) => existsSync(join(repo, dir, ".git")))
}

/**
 * The merge computed in memory (git merge-tree), plus every reason it must
 * not run. Pass a scratch-object `env` for a dry run.
 */
export function planUpgrade(
    repo: string,
    base: StarterBase,
    starterCommit: string,
    to: StarterIdentity,
    options: { allowDelete?: string[]; env?: NodeJS.ProcessEnv } = {},
): UpgradePlan {
    requireMergeTree(repo)
    const env = options.env
    const merged = git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", starterCommit], { allowFailure: true, env })
    if (merged.status !== 0 && merged.status !== 1) {
        throw new CliError(`git merge-tree failed: ${(merged.stderr || merged.stdout).trim()}`, EXIT_FAILURE)
    }
    const [tree, ...rest] = merged.stdout.split("\n")
    const conflicts = merged.status === 1 ? [...new Set(rest.filter((line) => line.trim() !== ""))] : []
    const starterChanges = nameStatus(repo, base.commit, starterCommit, env)
    const projectChanges = tree ? nameStatus(repo, "HEAD", tree.trim(), env) : []
    const blockers: UpgradeBlocker[] = []
    const notes: string[] = []

    // Independent of how the base was found: the merge may only touch
    // paths the starter changed between base and target.
    const starterPaths = new Set(starterChanges.map((change) => change.path))
    for (const change of projectChanges) {
        if (!starterPaths.has(change.path)) {
            blockers.push({ path: change.path, reason: "the merge would change it although the starter did not; refusing" })
        }
    }
    // An unverifiable base cannot prove a deletion is the starter's: each
    // needs the owner's explicit opt-in.
    if (!base.verified) {
        const allowed = new Set(options.allowDelete ?? [])
        for (const change of projectChanges) {
            if (change.status === "D" && !allowed.has(change.path)) {
                blockers.push({
                    path: change.path,
                    reason: `would be deleted and the base is not a verifiable starter; only if it is a starter file you never kept: --allow-delete ${change.path}`,
                })
            }
        }
    }
    const links = gitlinks(repo)
    const headPaths = new Set(git(repo, ["ls-tree", "-r", "-z", "--name-only", "HEAD"]).stdout.split("\0").filter(Boolean))
    for (const change of starterChanges) {
        const link = links.find((entry) => change.path === entry || change.path.startsWith(`${entry}/`))
        const nested = link ?? nestedRepositoryOf(repo, change.path)
        if (nested !== undefined) {
            blockers.push({ path: change.path, reason: `inside the nested repository or submodule ${nested}/; the upgrade never writes there` })
            continue
        }
        if (change.status !== "D" && !headPaths.has(change.path) && existsInWorkTree(repo, change.path)) {
            blockers.push({
                path: change.path,
                reason: "the starter adds this path and an untracked or ignored local file is there; move it away first (it would be overwritten)",
            })
        }
    }
    for (const dir of untrackedNestedRepositories(repo)) {
        notes.push(`Skipped the untracked nested repository ${dir}/: the upgrade does not touch it.`)
    }
    if (base.skipped.length > 0) {
        notes.push(
            `Ignored ${base.skipped.length} later commit(s) that name a starter tree but hold other changes (a squashed or rebased upgrade); ` +
                "the older verified base is used, so files that upgrade changed may conflict.",
        )
    }
    const files = classifyUpgradeFiles(repo, base.commit, starterCommit, starterChanges, conflicts, env)
    return {
        base,
        from: starterIdentityAt(repo, base.commit, env),
        to,
        head: starterIdentityAt(repo, "HEAD", env),
        starterCommit,
        starterChanges,
        conflicts,
        projectChanges,
        blockers,
        notes,
        files,
        extensionPointCandidates: files.filter(isExtensionPointCandidate),
    }
}

/** path -> blob id of every file in a revision. */
function blobsAt(repo: string, rev: string, env?: NodeJS.ProcessEnv): Map<string, string> {
    const blobs = new Map<string, string>()
    for (const line of git(repo, ["ls-tree", "-r", "-z", rev], { env }).stdout.split("\0")) {
        const tab = line.indexOf("\t")
        if (tab < 0) {
            continue
        }
        const [, , blob = ""] = line.slice(0, tab).split(" ")
        blobs.set(line.slice(tab + 1), blob)
    }
    return blobs
}

const PRISTINE_MANIFEST = ".pristine-manifest.json"
const SEED_FILES = "scripts/kernel-seed-files.json"

/** Files the kernel owns at a revision: every path listed in a surface's pristine manifest. */
function kernelOwnedAt(repo: string, rev: string, paths: Iterable<string>, env?: NodeJS.ProcessEnv): Set<string> {
    const owned = new Set<string>()
    for (const path of paths) {
        if (path !== PRISTINE_MANIFEST && !path.endsWith(`/${PRISTINE_MANIFEST}`)) {
            continue
        }
        const dir = path === PRISTINE_MANIFEST ? "" : path.slice(0, -PRISTINE_MANIFEST.length - 1)
        try {
            const manifest = JSON.parse(readFileAt(repo, rev, path, env) ?? "{}") as Record<string, unknown>
            for (const relativePath of Object.keys(manifest)) {
                owned.add(dir === "" ? relativePath : `${dir}/${relativePath}`)
            }
        } catch {
            // An unreadable manifest owns nothing; the file is still listed as a starter file.
        }
    }
    return owned
}

function seedFilesAt(repo: string, rev: string, env?: NodeJS.ProcessEnv): Set<string> {
    try {
        const parsed = JSON.parse(readFileAt(repo, rev, SEED_FILES, env) ?? "{}") as { files?: Record<string, unknown> }
        return new Set(Object.keys(parsed.files ?? {}))
    } catch {
        return new Set()
    }
}

/**
 * Per file the starter changed: what it did, what this project did, and
 * what the merge does with the two (`conflicts` from git merge-tree).
 */
export function classifyUpgradeFiles(
    repo: string,
    baseCommit: string,
    starterCommit: string,
    starterChanges: FileChange[],
    conflicts: string[],
    env?: NodeJS.ProcessEnv,
): UpgradeFile[] {
    const baseBlobs = blobsAt(repo, baseCommit, env)
    const headBlobs = blobsAt(repo, "HEAD", env)
    const starterBlobs = blobsAt(repo, starterCommit, env)
    const kernelOwned = new Set([
        ...kernelOwnedAt(repo, baseCommit, baseBlobs.keys(), env),
        ...kernelOwnedAt(repo, starterCommit, starterBlobs.keys(), env),
    ])
    const seeds = new Set([...seedFilesAt(repo, baseCommit, env), ...seedFilesAt(repo, starterCommit, env)])
    const conflicted = new Set(conflicts)
    return starterChanges
        .map((change): UpgradeFile => {
            const baseBlob = baseBlobs.get(change.path)
            const headBlob = headBlobs.get(change.path)
            const newBlob = starterBlobs.get(change.path)
            const kernelChange = change.status === "A" ? "added" : change.status === "D" ? "removed" : "modified"
            const project =
                headBlob === baseBlob ? "unchanged" : headBlob === undefined ? "deleted" : "edited"
            const result = conflicted.has(change.path)
                ? "conflict"
                : headBlob === newBlob
                  ? "current"
                  : project === "unchanged"
                    ? "applies"
                    : "merges"
            const owner = seeds.has(change.path) ? "seed" : kernelOwned.has(change.path) ? "kernel" : "starter"
            return { path: change.path, kernelChange, project, result, owner }
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/**
 * Files a project is expected to edit (manifests, lockfiles, stamps, the
 * kernel's own bookkeeping): never extension-point feedback.
 */
const EXPECTED_PROJECT_EDITS =
    /^(?:.*(?:^|\/)generated\/.*|.*\.generated\.[\w]+|package(?:-lock)?\.json|.*\/package(?:-lock)?\.json|repobot\.[\w.-]+\.json|env\.manifest\.json|kernel-contract\.json|\.repobot-template[\w.-]*|README\.md|AGENTS\.md|.*\/\.pristine-manifest\.json|.*\/\.kernel-refresh-ref)$/

function isExtensionPointCandidate(file: UpgradeFile): boolean {
    return (
        file.owner !== "seed" &&
        file.project !== "unchanged" &&
        (file.result === "merges" || file.result === "conflict") &&
        !EXPECTED_PROJECT_EDITS.test(file.path)
    )
}

export interface UpgradeResult {
    branch: string
    /** The merge commit; null when the merge stopped on conflicts. */
    commit: string | null
    /** Conflicts left for the owner (seed files are already resolved to the app's copy). */
    conflicts: string[]
    /** Of `conflicts`, the ones both sides added (no common version). */
    addAddConflicts: string[]
    /** Seed files resolved automatically to the app's version. */
    keptOurs: string[]
    /** The branch the checkout was on before (to go back to). */
    previousBranch: string | null
}

/**
 * A branch name that does not exist yet for this upgrade. The label is the
 * starter's stamp (`rt-` + 20 hex on current kernels) cut to letters,
 * digits, `_` and `-`: no `.`, `/`, `@{` or whitespace survives, so no stamp
 * text can make an invalid or surprising ref name (`..`, `.lock`).
 */
export function upgradeBranchName(to: StarterIdentity, starterCommit: string): string {
    const label = (to.stamp ?? starterCommit).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 24)
    return `spaceboy/starter-upgrade-${to.contractVersion !== null ? `v${to.contractVersion}-` : ""}${label}`
}

export function blockersError(blockers: UpgradeBlocker[]): CliError {
    return new CliError(
        `The upgrade would touch ${blockers.length} path(s) it must not; nothing was changed:\n` +
            blockers.map((blocker) => `  ${blocker.path}: ${blocker.reason}`).join("\n"),
        EXIT_FAILURE,
        undefined,
        undefined,
        { blockers },
    )
}

/**
 * Creates `branch` at HEAD, switches to it and merges the starter commit
 * (never fast-forward, never forced, hooks off). Refuses a plan with
 * blockers. On conflicts the merge is left in progress on the new branch.
 */
export function applyUpgrade(repo: string, plan: UpgradePlan, branch: string): UpgradeResult {
    if (plan.blockers.length > 0) {
        throw blockersError(plan.blockers)
    }
    if (git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFailure: true }).status === 0) {
        throw new CliError(
            `Branch ${branch} already exists (an earlier upgrade attempt?). Review or delete it (git branch -D ${branch}), or pass --branch <name>.`,
            EXIT_USAGE,
        )
    }
    const current = git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true })
    const previousBranch = current.status === 0 ? current.stdout.trim() : null
    git(repo, ["switch", "--quiet", "-c", branch])
    const merged = git(
        repo,
        [...identityArgs(repo), "merge", "--no-ff", "--no-edit", "--no-verify", "-m", upgradeMessage(plan), plan.starterCommit],
        { allowFailure: true },
    )
    if (merged.status === 0) {
        return { branch, commit: git(repo, ["rev-parse", "HEAD"]).stdout.trim(), conflicts: [], addAddConflicts: [], keptOurs: [], previousBranch }
    }
    const conflicted = unmergedPaths(repo)
    if (conflicted.length === 0) {
        throw new CliError(`git merge failed: ${(merged.stderr || merged.stdout).trim()}`, EXIT_FAILURE)
    }
    // Seed files are written once and then owned by the app; a conflict on
    // one (the app edited a copy the kernel delivered after the base) is
    // always the app's to win.
    const seeds = seedFilesAt(repo, plan.starterCommit)
    const keptOurs: string[] = []
    for (const path of conflicted.filter((entry) => seeds.has(entry))) {
        if (
            git(repo, ["checkout", "--ours", "--", path], { allowFailure: true }).status === 0 &&
            git(repo, ["add", "--", path], { allowFailure: true }).status === 0
        ) {
            keptOurs.push(path)
        }
    }
    const remaining = unmergedPaths(repo)
    if (remaining.length === 0) {
        git(repo, [...identityArgs(repo), "commit", "--no-edit", "--no-verify"])
        return { branch, commit: git(repo, ["rev-parse", "HEAD"]).stdout.trim(), conflicts: [], addAddConflicts: [], keptOurs, previousBranch }
    }
    return { branch, commit: null, conflicts: remaining, addAddConflicts: addAddPaths(repo), keptOurs, previousBranch }
}

function unmergedPaths(repo: string): string[] {
    return git(repo, ["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter((line) => line.trim() !== "")
}

/** Unmerged paths with no common ancestor version (stage 1) but both sides present (stages 2 and 3). */
function addAddPaths(repo: string): string[] {
    const stages = new Map<string, Set<string>>()
    for (const line of git(repo, ["ls-files", "-u", "-z"]).stdout.split("\0")) {
        const tab = line.indexOf("\t")
        if (tab < 0) {
            continue
        }
        const stage = line.slice(0, tab).split(" ")[2] ?? ""
        const path = line.slice(tab + 1)
        stages.set(path, (stages.get(path) ?? new Set()).add(stage))
    }
    return [...stages].filter(([, set]) => !set.has("1") && set.has("2") && set.has("3")).map(([path]) => path)
}

/** One line per seed file the upgrade resolved to the app's version. */
export function keptOursLine(path: string): string {
    return `Kept your version of ${path} (a seed file the kernel delivered after your base; the app owns it).`
}

/**
 * Kernel refresh stamps (`<surface>/.kernel-refresh-ref`) the target starter
 * carries that this checkout lacks or holds with other contents: the
 * checkout's kernel is older than the upgrade target's.
 */
export function staleRefreshStamps(repo: string, starterCommit: string, env?: NodeJS.ProcessEnv): string[] {
    const stale: string[] = []
    const paths = git(repo, ["ls-tree", "-r", "-z", "--name-only", starterCommit], { env }).stdout.split("\0")
    for (const path of paths) {
        if (path !== ".kernel-refresh-ref" && !path.endsWith("/.kernel-refresh-ref")) {
            continue
        }
        const target = readFileAt(repo, starterCommit, path, env)?.trim()
        const mine = readFileAt(repo, "HEAD", path, env)?.trim()
        if (target && mine !== target) {
            stale.push(path)
        }
    }
    return stale
}

function describeIdentity(identity: StarterIdentity): string {
    return `contract v${identity.contractVersion ?? "?"}, stamp ${identity.stamp ?? "none"}`
}

export function starterCommitMessage(projectId: string, to: StarterIdentity, ref: string): string {
    return [
        `Spaceboy starter for ${projectId} (${describeIdentity(to)})`,
        "",
        `The unmodified starter tree of project ${projectId} at ${ref}, recorded by`,
        "`spaceboy kernel upgrade` as the merge source. Do not edit; the next upgrade",
        "uses it as its base.",
    ].join("\n")
}

export function upgradeMessage(plan: UpgradePlan): string {
    return [
        `Upgrade the Spaceboy starter to contract v${plan.to.contractVersion ?? "?"} (from v${plan.from.contractVersion ?? "?"})`,
        "",
        `Three-way merge of the starter's changes (${describeIdentity(plan.from)} -> ${describeIdentity(plan.to)})`,
        `into this project, made by \`spaceboy kernel upgrade\`. Base: ${plan.base.commit.slice(0, 12)}.`,
        "Land this branch with a merge commit (not squash or rebase) so the next upgrade finds its base.",
    ].join("\n")
}

/** What to do with one conflicted file, by where it sits in a project. */
export function conflictGuidance(path: string, addAdd = false): string {
    const takeStarter = `take the starter's version: git checkout --theirs -- ${path}`
    if (path === "package-lock.json" || path.endsWith("/package-lock.json")) {
        return `${takeStarter}; then npm install (re-adds your dependencies) and git add ${path}`
    }
    if (
        path === "kernel-contract.json" ||
        path === ".repobot-template-ref" ||
        path.endsWith("/.pristine-manifest.json") ||
        path.endsWith("/.kernel-refresh-ref") ||
        path === ".pinned-tests.json" ||
        path.endsWith("/.pinned-tests.json")
    ) {
        return `platform-owned stamp; ${takeStarter}`
    }
    if (/^web\/(?:design-system|app\/src\/View\/Landing|app\/src\/View\/Site)\//.test(path)) {
        return `kernel surface the preflight keeps pristine; ${takeStarter}, and move your change into repobot.theme.json, repobot.landing.json, repobot.project.json or web/app/src/Theme/overrides/`
    }
    if (/(?:^|\/)generated\/|\.generated\./.test(path)) {
        return `generated file: ${takeStarter}, then regenerate it (npm run codegen, or the project's generator) and git add ${path}`
    }
    if (/\.(?:png|ico|icns|jpe?g|webp|gif|svg|pdf|woff2?|ttf)$/i.test(path)) {
        return `binary asset: keep yours (git checkout --ours -- ${path}) or take the starter's (git checkout --theirs -- ${path}), then git add ${path}`
    }
    if (/(?:^|\/)migrations\//.test(path)) {
        return "database migration: never rewrite one that already ran; keep both migrations (rename the one that has never been deployed if their numbers collide)"
    }
    if (/^(?:repobot\.[\w.-]+\.json|env\.manifest\.json|package\.json)$/.test(path) || path.endsWith("/package.json")) {
        return "project manifest: keep your entries and add the starter's new ones by hand, then check the JSON parses"
    }
    if (addAdd) {
        return (
            "both sides added this file, so git has no common version. Likely cause: the kernel delivered it after your starter base " +
            "(your checkout's kernel is older than this upgrade; `spaceboy kernel refresh` first next time), or you created a file the starter now also ships. " +
            `Keep yours if it is app code (git checkout --ours -- ${path}), take the kernel's if you never meant to own it (git checkout --theirs -- ${path}), ` +
            `or merge by hand; then git add ${path}`
        )
    }
    return "edit it to keep both your change and the starter's, and remove the conflict markers"
}

/** The project's own check scripts, as commands to run after the merge. */
export function projectCheckCommands(repo: string): string[] {
    const path = join(repo, "package.json")
    if (!existsSync(path)) {
        return []
    }
    let scripts: Record<string, unknown> = {}
    try {
        scripts = (JSON.parse(readFileSync(path, "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}
    } catch {
        return []
    }
    const has = (name: string): boolean => typeof scripts[name] === "string"
    // An umbrella gate (the starter's is check:all) stands for the narrower ones.
    const umbrella = ["check:all", "check", "verify"].find(has)
    const present = umbrella !== undefined ? [umbrella, ...(has("test") ? ["test"] : [])] : ["typecheck", "lint", "test"].filter(has)
    return ["npm install", ...present.map((name) => (name === "test" ? "npm test" : `npm run ${name}`))]
}

/**
 * Checks a tar listing before extraction: no absolute paths, no `..`
 * segments, no hard links, no symlink pointing outside the archive root,
 * and no entry beneath a symlink (the write-through-a-link escape).
 * `names` is `tar -tzf` output, `verbose` the `tar -tvzf` lines in the same
 * order. Returns the problems (empty: safe).
 */
export function tarListingProblems(names: string[], verbose: string[], stripComponents = 1): string[] {
    if (names.length !== verbose.length) {
        return ["the archive listing is inconsistent"]
    }
    const problems: string[] = []
    const symlinks = new Set<string>()
    names.forEach((rawName, index) => {
        const name = rawName.replace(/\/$/, "")
        const line = verbose[index] ?? ""
        if (name === "") {
            return
        }
        if (isAbsolute(name) || /^[A-Za-z]:/.test(name)) {
            problems.push(`${rawName}: absolute path`)
            return
        }
        if (name.split("/").some((segment) => segment === "..")) {
            problems.push(`${rawName}: contains ..`)
            return
        }
        if (line.startsWith("h") || / link to /.test(line)) {
            problems.push(`${rawName}: hard link`)
            return
        }
        if (line.startsWith("l")) {
            const arrow = line.lastIndexOf(" -> ")
            const target = arrow >= 0 ? line.slice(arrow + 4) : ""
            const stripped = name.split("/").slice(stripComponents).join("/")
            const resolved = posix.normalize(posix.join(posix.dirname(stripped), target))
            if (target === "" || posix.isAbsolute(target) || resolved === ".." || resolved.startsWith("../")) {
                problems.push(`${rawName}: link leaving the starter (${target || "unknown target"})`)
                return
            }
            symlinks.add(name)
        }
    })
    for (const rawName of names) {
        const parts = rawName.replace(/\/$/, "").split("/")
        for (let length = 1; length < parts.length; length += 1) {
            if (symlinks.has(parts.slice(0, length).join("/"))) {
                problems.push(`${rawName}: written through the link ${parts.slice(0, length).join("/")}`)
                break
            }
        }
    }
    return problems
}

function listTar(archive: string, verbose: boolean): string[] {
    const result = spawnSync("tar", [verbose ? "-tvzf" : "-tzf", archive], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
    if (result.status !== 0) {
        throw new CliError(`Reading the starter archive failed: ${(result.stderr || "").trim()}`, EXIT_FAILURE)
    }
    return result.stdout.split("\n").filter((line) => line !== "")
}

/** After extraction: every symlink in `dir` stays inside it. */
function assertNoEscapingLinks(root: string, dir: string = root): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isSymbolicLink()) {
            const inside = relative(root, resolve(dirname(path), readlinkSync(path)))
            if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
                throw new CliError(`The starter archive has unsafe entries (a link leaving it: ${relative(root, path)}); nothing was changed.`, EXIT_FAILURE)
            }
        } else if (entry.isDirectory()) {
            assertNoEscapingLinks(root, path)
        }
    }
}

/**
 * Downloads the starter tarball to a scratch file, refuses unsafe entries,
 * then extracts it into `dir` (GitHub's single top-level folder dropped).
 */
export async function downloadStarterSafely(url: string, dir: string): Promise<void> {
    const scratch = mkdtempSync(join(tmpdir(), "spaceboy-starter-archive-"))
    try {
        const archive = join(scratch, "starter.tar.gz")
        let response: Response
        try {
            response = await fetch(url)
        } catch (error) {
            throw new CliError(`Download failed: ${error instanceof Error ? error.message : String(error)}`, EXIT_FAILURE)
        }
        if (!response.ok || response.body === null) {
            throw new CliError(`Download failed with HTTP ${response.status}; run the command again for a fresh link.`, EXIT_FAILURE)
        }
        await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(archive))
        const problems = tarListingProblems(listTar(archive, false), listTar(archive, true))
        if (problems.length > 0) {
            throw new CliError(`The starter archive has unsafe entries; nothing was changed:\n  ${problems.slice(0, 20).join("\n  ")}`, EXIT_FAILURE)
        }
        mkdirSync(dir, { recursive: true })
        const extracted = spawnSync("tar", ["-xzf", archive, "--strip-components=1", "--no-same-owner", "-C", dir], { encoding: "utf8" })
        if (extracted.status !== 0) {
            throw new CliError(`Extracting the starter failed: ${(extracted.stderr || "").trim()}`, EXIT_FAILURE)
        }
        assertNoEscapingLinks(dir)
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}
