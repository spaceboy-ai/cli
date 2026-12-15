import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { Readable } from "node:stream"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import { CreateProjectSourceDownloadData, createProjectSourceDownloadMutation } from "../operations.js"
import { printDiagnostic, printJson, printLine, printSuccess } from "../output.js"
import { writeProjectLink } from "../projectLink.js"
import { STARTER_TREE_TRAILER } from "../starterUpgrade.js"

/**
 * `spaceboy init`: put a project's repository (its full-stack starter, or
 * whatever was last merged) into a local folder as a fresh git checkout, so
 * a coding agent can write the app itself and ship it with `spaceboy push`.
 */
export function registerInitCommands(program: Command): void {
    program
        .command("init")
        .description(
            "Download a project's code (its full-stack starter) into a folder as a git checkout, linked to the project",
        )
        .requiredOption("--project <projectId>", "Project whose repository to download")
        .option("--dir <path>", "Target folder (created if missing; must be empty)", ".")
        .option("--ref <ref>", "Branch, tag or commit (default: the repository's default branch)")
        .option("--force", "Allow a non-empty folder (files from the download overwrite same-named files)")
        .action(async (options: { project: string; dir: string; ref?: string; force?: boolean }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const result = await initProject({ ...options, progress: !json })
            const { dir, ref, commit: head } = result
            if (json) {
                printJson(result)
                return
            }
            printSuccess(`${dir} holds ${options.project} at ${ref}${head ? ` (commit ${head.slice(0, 12)})` : ""}.`)
            printLine("")
            printLine("Next:")
            for (const step of result.nextSteps) {
                printLine(`  ${step}`)
            }
        })
}

export interface InitResult {
    projectId: string
    dir: string
    ref: string
    commit: string | null
    /** This checkout's own next steps, in order (install, run, push, deploy); added after the first release. */
    nextSteps: string[]
}

/**
 * The real commands for this checkout's shape: the package manager its
 * lockfile names, the local-run script it defines, and this project's push
 * and deploy. Nothing is suggested that the checkout cannot do.
 */
export function checkoutNextSteps(dir: string, projectId: string, cwd: string = process.cwd()): string[] {
    const steps: string[] = []
    const rel = resolve(dir) === resolve(cwd) ? "" : relativeTo(cwd, dir)
    if (rel !== "") {
        steps.push(`cd ${rel}`)
    }
    if (existsSync(join(dir, "AGENTS.md"))) {
        steps.push("Read AGENTS.md: where the data model, migrations, services, API and pages go.")
    }
    let scripts: Record<string, unknown> = {}
    const hasPackageJson = existsSync(join(dir, "package.json"))
    if (hasPackageJson) {
        try {
            const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }
            scripts = parsed.scripts ?? {}
        } catch {
            // An unreadable package.json: install and run steps are still named below.
        }
        const manager = existsSync(join(dir, "pnpm-lock.yaml"))
            ? "pnpm"
            : existsSync(join(dir, "yarn.lock"))
              ? "yarn"
              : "npm"
        const run = (script: string): string => (manager === "yarn" ? `yarn ${script}` : `${manager} run ${script}`)
        steps.push(`${manager} install`)
        if (typeof scripts["dev:up"] === "string") {
            steps.push(`${run("dev:up")}      # run it locally (Postgres via Docker, or DB_MODE=embedded)`)
        } else if (typeof scripts["dev"] === "string") {
            steps.push(`${run("dev")}      # run it locally`)
        } else if (typeof scripts["start"] === "string") {
            steps.push(`${manager === "npm" ? "npm start" : run("start")}      # run it locally`)
        }
    }
    steps.push('git add -A && git commit -m "..."   # push sends committed files only')
    steps.push("spaceboy push                      # check, merge into main, deploy to development, print the URL")
    steps.push(`spaceboy deploy --project ${projectId} --target production   # when development looks right`)
    return steps
}

function relativeTo(cwd: string, dir: string): string {
    const rel = relative(cwd, dir)
    return rel.startsWith("..") || isAbsolute(rel) ? dir : rel
}

/** Poll cadence while a just-created project's repository is being made; tests shrink it. */
export const repositoryReadyPolling = { intervalMs: 10_000, maxAttempts: 18 }

/**
 * Download a project's repository into `dir` as a linked git checkout.
 * Shared by `init` and `start`. A project created moments ago has no
 * repository yet: wait for it (about three minutes at most) instead of
 * refusing.
 */
export async function initProject(options: {
    project: string
    dir: string
    ref?: string
    force?: boolean
    /** Progress lines on stderr while waiting (off for --json: stdout stays one JSON value, stderr quiet). */
    progress?: boolean
}): Promise<InitResult> {
    const progress = options.progress !== false
    const startedAt = Date.now()
    const dir = resolve(options.dir)
    mkdirSync(dir, { recursive: true })
    const existing = readdirSync(dir).filter((name) => name !== ".DS_Store")
    if (existing.length > 0 && options.force !== true) {
        throw new CliError(
            `${dir} is not empty (${existing.slice(0, 5).join(", ")}${existing.length > 5 ? ", ..." : ""}). Use an empty folder, or pass --force.`,
            EXIT_USAGE,
        )
    }
    requireTool("tar")
    requireTool("git")

    let data: CreateProjectSourceDownloadData | undefined
    for (let attempt = 1; data === undefined; attempt += 1) {
        try {
            data = await graphqlRequest<CreateProjectSourceDownloadData>(createProjectSourceDownloadMutation, {
                input: { projectId: options.project, ...(options.ref ? { ref: options.ref } : {}) },
            })
        } catch (error) {
            const notReady = error instanceof CliError && /not ready yet/i.test(error.message)
            if (!notReady || attempt >= repositoryReadyPolling.maxAttempts) {
                throw error
            }
            if (progress) {
                const elapsed = Math.round((Date.now() - startedAt) / 1000)
                printDiagnostic(
                    attempt === 1
                        ? "The project's repository is still being created (usually 30 to 60 s); waiting for it..."
                        : `  still creating the repository (${elapsed} s so far; giving up after about ${Math.round((repositoryReadyPolling.intervalMs * repositoryReadyPolling.maxAttempts) / 1000)} s)`,
                )
            }
            await new Promise((done) => setTimeout(done, repositoryReadyPolling.intervalMs))
        }
    }
    const download = data.createProjectSourceDownload
    if (progress) {
        printDiagnostic(`Downloading ${options.project} at ${download.ref}...`)
    }
    await downloadAndExtract(download.url, dir)

    const hadGit = existsSync(join(dir, ".git"))
    if (!hadGit) {
        git(dir, ["init", "--quiet", "--initial-branch=main"])
    }
    writeProjectLink(dir, options.project)
    appendFileSync(join(dir, ".git", "info", "exclude"), "\n# spaceboy init: project link\n.spaceboy/\n")
    git(dir, ["add", "-A"])
    // A download into an empty, new checkout is exactly the starter: record
    // its tree, so `spaceboy kernel upgrade` can verify this commit as its
    // base. A folder that already held files or history gets no record.
    const subject = `Spaceboy project ${options.project} at ${download.ref}`
    const pristine = !hadGit && existing.length === 0
    const committed = commit(
        dir,
        pristine ? `${subject}\n\n${STARTER_TREE_TRAILER}: ${git(dir, ["write-tree"]).trim()}` : subject,
    )
    const head = committed ? git(dir, ["rev-parse", "HEAD"]).trim() : null
    return {
        projectId: options.project,
        dir,
        ref: download.ref,
        commit: head,
        nextSteps: checkoutNextSteps(dir, options.project),
    }
}

function requireTool(name: string): void {
    const probe = spawnSync(name, ["--version"], { stdio: "ignore" })
    if (probe.error) {
        throw new CliError(`spaceboy init needs \`${name}\` on PATH.`, EXIT_FAILURE)
    }
}

function git(dir: string, args: string[]): string {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
    if (result.status !== 0) {
        throw new CliError(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`, EXIT_FAILURE)
    }
    return result.stdout
}

/**
 * Commits with the user's git identity, or a neutral one when none is set.
 * With `paths`, only those files (staged first), whatever else is staged.
 */
export function commit(dir: string, message: string, paths: string[] = []): boolean {
    if (paths.length > 0) {
        git(dir, ["add", "--", ...paths])
    }
    if (spawnSync("git", ["-C", dir, "diff", "--cached", "--quiet", "--", ...paths]).status === 0) {
        return false
    }
    const hasIdentity = spawnSync("git", ["-C", dir, "config", "user.email"], { encoding: "utf8" }).stdout.trim() !== ""
    const identity = hasIdentity ? [] : ["-c", "user.name=Spaceboy CLI", "-c", "user.email=cli@users.noreply.spaceboy.ai"]
    const only = paths.length > 0 ? ["--", ...paths] : []
    const result = spawnSync("git", ["-C", dir, ...identity, "commit", "--quiet", "-m", message, ...only], { encoding: "utf8" })
    if (result.status !== 0) {
        throw new CliError(`git commit failed: ${(result.stderr || result.stdout).trim()}`, EXIT_FAILURE)
    }
    return true
}

/** Streams the gzipped tarball into `tar`, dropping GitHub's top-level folder. */
export async function downloadAndExtract(url: string, dir: string): Promise<void> {
    let response: Response
    try {
        response = await fetch(url)
    } catch (error) {
        throw new CliError(`Download failed: ${error instanceof Error ? error.message : String(error)}`, EXIT_FAILURE)
    }
    if (!response.ok || response.body === null) {
        throw new CliError(`Download failed with HTTP ${response.status}; run init again for a fresh link.`, EXIT_FAILURE)
    }
    const tar = spawn("tar", ["-xzf", "-", "--strip-components=1", "-C", dir], { stdio: ["pipe", "ignore", "pipe"] })
    let stderr = ""
    tar.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString()
    })
    const exited = new Promise<number>((resolveExit, rejectExit) => {
        tar.on("error", rejectExit)
        tar.on("close", (code) => resolveExit(code ?? 1))
    })
    Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]).pipe(tar.stdin)
    const code = await exited
    if (code !== 0) {
        throw new CliError(`Extracting the download failed: ${stderr.trim() || `tar exited ${code}`}`, EXIT_FAILURE)
    }
}
