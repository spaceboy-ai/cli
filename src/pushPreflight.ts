import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { graphqlRequest, isUnknownInputFieldError, usageBillingRefusalOf } from "./client.js"
import { readConfig } from "./config.js"
import { CliError, EXIT_FAILURE, EXIT_FORBIDDEN, EXIT_PAUSED, TransientApiError } from "./errors.js"
import { GqlRepoAdoption } from "./operations.js"
import { printDiagnostic } from "./output.js"
import { personChoiceFor, PersonOption } from "./personChoice.js"

/**
 * What `spaceboy push` checks before anything is written, so that a push
 * whose deploy would be refused (asked before the upload), or whose code does
 * not compile (the project's check, run alongside the upload), leaves the
 * hosted repository untouched: nothing is committed, no pull request is
 * opened, nothing is merged.
 */

export const deployAdmissionCheckQuery = `
  query CliDeployAdmissionCheck($input: DeployAdmissionCheckInput!) {
    deployAdmissionCheck(input: $input) { admitted mainHeadSha }
  }
`

export interface AdmissionResult {
    /** The hosted default branch's head now; null when unknown (an older server, no answer). */
    mainHeadSha: string | null
}

/**
 * Asks the server whether the deploy after the merge would be admitted now
 * (the same rules the deploy runs: the free development environment, deploy
 * minutes, rate limits, a paused organization), reading only. A refusal
 * stops the push before the upload, with the server's refusal (code,
 * nextCommand, details) intact and "nothing was uploaded" said first. An
 * older server without the check, or no answer, lets the push go on: the
 * deploy still applies every rule.
 */
export async function refuseWhenDeployWouldBeRefused(request: {
    projectId: string
    target: "DEVELOPMENT" | "PRODUCTION"
    source: string
}): Promise<AdmissionResult> {
    const deployManifest = committedFile(request.source, "repobot.deploy.json")
    try {
        const data = await graphqlRequest<{ deployAdmissionCheck: { admitted: boolean; mainHeadSha?: string | null } }>(deployAdmissionCheckQuery, {
            input: { projectId: request.projectId, target: request.target, ...(deployManifest !== undefined ? { deployManifest } : {}) },
        })
        return { mainHeadSha: data.deployAdmissionCheck.mainHeadSha ?? null }
    } catch (error) {
        if (error instanceof TransientApiError || !(error instanceof CliError) || olderServer(error)) {
            return { mainHeadSha: null }
        }
        const refusal = usageBillingRefusalOf(error)
        const isRefusal =
            refusal !== undefined || error.exitCode === EXIT_FORBIDDEN || error.exitCode === EXIT_PAUSED || error.apiCode === "FAILED_PRECONDITION"
        if (!isRefusal) {
            // Not a refusal of the deploy (a bad manifest, say): the preflight
            // and the deploy report those in their own words.
            return { mainHeadSha: null }
        }
        throw new CliError(
            `Stopped before uploading: the ${request.target.toLowerCase()} deploy after the merge would be refused, so nothing was committed, opened or merged.\n${error.message}`,
            error.exitCode,
            error.apiCode,
            error.action,
            error.details,
        )
    }
}

/** What a refused development deploy says, in the server's own words, for a warning before any push. */
export interface DevelopmentDeployWarning {
    admitted: false
    code: string | null
    message: string
    /** A command the agent may run itself to clear it; null when only the person can decide (never a paid command). */
    nextCommand: string | null
    /** Set when the person must choose before anything is built (personChoiceFor). */
    options?: PersonOption[]
}

/**
 * The deploy is blocked and only the person can unblock it: the reason,
 * the options in their words, and what to tell them. `spaceboy start
 * --json` puts it first, so an agent stops before writing code.
 */
export interface DeployBlocked {
    reason: string
    message: string
    decidedBy: "person"
    ask: string
    options: PersonOption[]
}

/** The blocked block `start --json` leads with; undefined when nothing blocks the first deploy. */
export function deployBlockedFrom(warning: DevelopmentDeployWarning | undefined): DeployBlocked | undefined {
    if (warning === undefined) {
        return undefined
    }
    const options = warning.options ?? []
    return {
        reason: warning.code ?? "DEPLOY_REFUSED",
        message: warning.message,
        decidedBy: "person",
        ask:
            options.length > 0
                ? "Stop before building: the first `spaceboy push` would be refused. Ask your person to choose one of these options; do not pick one yourself (one costs money, one deletes data)."
                : "Stop before building: the first `spaceboy push` would be refused. Show your person this message and ask how to proceed.",
        options,
    }
}

/**
 * Asks the same read-only question `spaceboy push` asks (the deploy
 * admission check, development target) for a project that has no code yet,
 * so `start` and `projects create` can warn about a refusal (the free
 * development limit above all) before the work is written, not at the first
 * push. Returns undefined when the deploy would be admitted, or when the
 * answer is not a refusal of the deploy (an older server, a repository still
 * being created, no answer): the push itself still applies every rule.
 */
export async function developmentDeployWarning(projectId: string): Promise<DevelopmentDeployWarning | undefined> {
    try {
        await graphqlRequest(deployAdmissionCheckQuery, { input: { projectId, target: "DEVELOPMENT" } })
        return undefined
    } catch (error) {
        if (error instanceof TransientApiError || !(error instanceof CliError) || olderServer(error)) {
            return undefined
        }
        const refusal = usageBillingRefusalOf(error)
        // A structured refusal, or the platform's pause: not a repository that is still being created.
        if (refusal === undefined && error.exitCode !== EXIT_PAUSED) {
            return undefined
        }
        const code = refusal?.code ?? error.apiCode ?? null
        const options = personChoiceFor(code, refusal, projectId)
        if (options !== undefined) {
            // Only the person can choose: no command (above all no paid one) is offered as the next step.
            return { admitted: false, code, message: error.message, nextCommand: null, options }
        }
        return {
            admitted: false,
            code,
            message: error.message,
            nextCommand: refusal?.nextCommand ?? (error.action?.kind === "run_command" ? error.action.value : null),
        }
    }
}

/** Prints the warning (stderr, so --json stdout stays one value). */
export function printDevelopmentDeployWarning(warning: DevelopmentDeployWarning): void {
    printDiagnostic("Blocked: a development deploy of this project would be refused right now, so the first `spaceboy push` would stop. Sort it out before writing code.")
    printDiagnostic(warning.message)
    if (warning.options !== undefined && warning.options.length > 0) {
        printDiagnostic("Your person must choose one (do not pick for them):")
        warning.options.forEach((option, index) => {
            printDiagnostic(`  ${index + 1}. ${option.summary} \`${option.command}\``)
        })
    } else if (warning.nextCommand !== null) {
        printDiagnostic(`Next: ${warning.nextCommand}`)
    }
}

function olderServer(error: CliError): boolean {
    return (
        (/deployAdmissionCheck|DeployAdmissionCheck|mainHeadSha/.test(error.message) && /Cannot query field|Unknown type|is not defined/.test(error.message)) ||
        isUnknownInputFieldError(error, "deployManifest")
    )
}

/** A file as committed at HEAD (what push uploads), relative to the pushed folder, or undefined. */
function committedFile(source: string, path: string): string | undefined {
    const result = spawnSync("git", ["-C", source, "show", `HEAD:./${path}`], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
    return result.status === 0 ? result.stdout : undefined
}

/** How many error lines a refused check carries (stderr and --json). */
export const CHECK_ERROR_LINES = 30

/** How long the project's check may run before the push refuses (`--check-timeout <seconds>`). */
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 120

/** The most output the check may print before it is stopped (it is then not judged). */
const CHECK_MAX_OUTPUT_BYTES = 64 * 1024 * 1024

/**
 * The variables the CLI reads (its API key, agent session and conversation,
 * config path): never passed to the project's own scripts, and their values
 * never echoed back from the scripts' output.
 */
const CREDENTIAL_VARIABLE = /^(SPACEBOY|REPOBOT)_/

/** The environment for the project's check: everything but the CLI's credentials. */
export function checkEnvironment(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; secrets: string[] } {
    const kept: NodeJS.ProcessEnv = {}
    const secrets: string[] = []
    for (const [name, value] of Object.entries(env)) {
        if (CREDENTIAL_VARIABLE.test(name)) {
            if (value !== undefined && value.length >= 8) {
                secrets.push(value)
            }
            continue
        }
        kept[name] = value
    }
    // The key kept by `spaceboy login` lives in the config file, not the
    // environment: redacted too if a script prints it.
    try {
        const stored = readConfig().token
        if (stored !== undefined && stored.length >= 8) {
            secrets.push(stored)
        }
    } catch {
        // No readable config: nothing stored to redact.
    }
    return { env: { ...kept, FORCE_COLOR: "0", NO_COLOR: "1" }, secrets }
}

/** Output with every credential value replaced. */
export function redact(text: string, secrets: string[]): string {
    return secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text)
}

/** What a finished `npm run check` process left: its exit, its output, or why it could not be judged. */
interface CheckRun {
    status: number | null
    signal: NodeJS.Signals | null
    output: string
    /** ETIMEDOUT (stopped at the timeout), ENOBUFS (too much output), or spawn's own error code. */
    errorCode?: string
    errorMessage?: string
}

/** How to stop each check still running (its whole process group). */
const runningChecks = new Set<() => void>()

/**
 * Stops every project check still running: its process group is killed and
 * its result settles as STOPPED. `push` calls it in a finally around the
 * whole command, so a push that ends early (packing or the upload threw)
 * leaves no detached check behind and does not wait for it.
 */
export function stopProjectChecks(): void {
    for (const stop of [...runningChecks]) {
        stop()
    }
}

const onExit = (): void => stopProjectChecks()
const onSignal = (signal: NodeJS.Signals): void => {
    stopProjectChecks()
    // Our listener replaced the default action: take it again, as if we had
    // never listened (other listeners, if any, decide as before).
    removeCheckHooks()
    if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal)
    }
}

/** A detached check outlives the CLI unless killed: on exit, SIGINT and SIGTERM it is. */
function addCheckHooks(): void {
    if (runningChecks.size === 1) {
        process.on("exit", onExit)
        process.on("SIGINT", onSignal)
        process.on("SIGTERM", onSignal)
    }
}

function removeCheckHooks(): void {
    process.off("exit", onExit)
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
}

/**
 * Runs `npm run --silent check` without blocking the event loop, so the
 * push can pack and upload while it runs. Its own process group on POSIX:
 * at the timeout the whole group is killed (npm's children included), and
 * the result does not wait for a grandchild that kept the pipes open. The
 * group is also killed when the CLI exits or is interrupted, and by
 * stopProjectChecks.
 */
function spawnCheck(source: string, env: NodeJS.ProcessEnv, timeoutSeconds: number, fast: boolean): Promise<CheckRun> {
    return new Promise((resolvePromise) => {
        let settled = false
        let output = ""
        let bytes = 0
        const posix = process.platform !== "win32"
        const child = spawn("npm", ["run", "--silent", "check", ...(fast ? ["--", "--fast"] : [])], {
            cwd: source,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            detached: posix,
            // npm is npm.cmd on Windows, which only a shell finds.
            shell: !posix,
        })
        const kill = (): void => {
            try {
                if (posix && child.pid !== undefined) {
                    process.kill(-child.pid, "SIGKILL")
                } else {
                    child.kill("SIGKILL")
                }
            } catch {
                // Already gone.
            }
        }
        const finish = (run: CheckRun): void => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            runningChecks.delete(stop)
            if (runningChecks.size === 0) {
                removeCheckHooks()
            }
            resolvePromise(run)
        }
        const stop = (): void => {
            kill()
            finish({ status: null, signal: "SIGKILL", output, errorCode: "STOPPED" })
        }
        runningChecks.add(stop)
        addCheckHooks()
        const timer = setTimeout(() => {
            kill()
            finish({ status: null, signal: "SIGKILL", output, errorCode: "ETIMEDOUT" })
        }, timeoutSeconds * 1000)
        const collect = (chunk: Buffer): void => {
            bytes += chunk.length
            if (bytes > CHECK_MAX_OUTPUT_BYTES) {
                kill()
                finish({ status: null, signal: "SIGKILL", output, errorCode: "ENOBUFS" })
                return
            }
            output += chunk.toString("utf8")
        }
        child.stdout?.on("data", collect)
        child.stderr?.on("data", collect)
        child.on("error", (error: NodeJS.ErrnoException) => {
            finish({ status: null, signal: null, output, errorCode: error.code, errorMessage: error.message })
        })
        child.on("close", (status, signal) => {
            finish({ status, signal, output })
        })
    })
}

/**
 * Whether the project's `npm run check` is the starter's check script and
 * that script takes `--fast` (it skips typechecks a development deploy does
 * not need: the kernel-owned web packages and the typed client). Any other
 * check, or an older starter's, runs as it is.
 */
export function checkSupportsFast(source: string, checkScript: unknown): boolean {
    if (typeof checkScript !== "string" || !/^bash scripts\/check-fast\.sh\s*$/.test(checkScript.trim())) {
        return false
    }
    try {
        return readFileSync(join(source, "scripts", "check-fast.sh"), "utf8").includes("--fast)")
    } catch {
        return false
    }
}

/**
 * The project's own fast check (`npm run check`, when package.json defines
 * a `check` script): a push whose code does not compile used to merge into
 * main and fail in the deploy build minutes later.
 *
 * It is started at once and returns a promise, so `push` packs, uploads and
 * preflights while it runs, and waits for it only before the first write
 * that counts (the commit and pull request, then the merge). A failing check
 * still stops the push with nothing committed, opened or merged; the
 * uploaded adoption is cancelled.
 *
 * - It runs on the working tree. Push uploads HEAD, so when the folder has
 *   uncommitted changes (`--allow-dirty`) the check would judge other code:
 *   it is skipped, and said so.
 * - It gets the CLI's environment without the CLI's credentials, and its
 *   output is redacted of them.
 * - It may run `timeoutSeconds` (then the push refuses, CHECK_TIMEOUT).
 * - When it cannot be judged (npm cannot be started, or it prints more than
 *   64 MB), the push goes on with a warning: that is not the code failing.
 * - It fails: the push refuses with the first errors (CHECK_FAILED).
 * `--no-check` skips it.
 *
 * The promise never rejects with anything but the CliError above.
 */
export function runProjectCheck(options: { source: string; rerunWithoutCheck: string; timeoutSeconds: number; dirty: boolean }): Promise<void> {
    const { source, rerunWithoutCheck } = options
    const packageJson = join(source, "package.json")
    if (!existsSync(packageJson)) {
        return Promise.resolve()
    }
    let scripts: Record<string, unknown> = {}
    try {
        scripts = (JSON.parse(readFileSync(packageJson, "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}
    } catch {
        return Promise.resolve()
    }
    if (typeof scripts["check"] !== "string") {
        return Promise.resolve()
    }
    if (options.dirty) {
        printDiagnostic(
            "[0/4] Check: not run. `npm run check` checks the working tree, which has uncommitted changes; this push sends the last commit, so the check would judge different code. Commit, then push again to have it checked.",
        )
        return Promise.resolve()
    }
    const fast = checkSupportsFast(source, scripts["check"])
    printDiagnostic(
        `[0/4] Check: npm run check${fast ? " -- --fast" : ""}, alongside the upload (up to ${options.timeoutSeconds} s; skip with --no-check)`,
    )
    const { env, secrets } = checkEnvironment(process.env)
    const startedAt = Date.now()
    return spawnCheck(source, env, options.timeoutSeconds, fast).then((result) => {
        const seconds = Math.round((Date.now() - startedAt) / 1000)
        if (result.errorCode === "ETIMEDOUT") {
            throw new CliError(
                `Stopped before merging: \`npm run check\` was still running after ${options.timeoutSeconds} s, so nothing was committed, opened or merged. ` +
                    `If the check is slow, give it longer with --check-timeout <seconds>; if it watches files, it never ends: push without it (${rerunWithoutCheck}).`,
                EXIT_FAILURE,
                "CHECK_TIMEOUT",
                { kind: "run_command", value: rerunWithoutCheck },
                { check: "npm run check", timeoutSeconds: options.timeoutSeconds, pushWithoutCheck: rerunWithoutCheck },
            )
        }
        if (result.errorCode === "STOPPED") {
            // The push ended (or was interrupted) before the check did.
            return
        }
        if (result.errorCode !== undefined) {
            // npm missing, or too much output: the code was not judged.
            printDiagnostic(
                `      WARNING: \`npm run check\` could not be judged (${result.errorCode}); pushing without it. The deploy build still compiles the code.`,
            )
            return
        }
        if (result.status === 0) {
            printDiagnostic(`      check passed (${seconds} s)`)
            // The folder was clean when the push started; the check (a
            // formatter, codegen) or someone else may have changed it while
            // it ran. Asked again now, so the note says what is true.
            const changed = uncommittedChangesIn(source)
            if (changed.length > 0) {
                printDiagnostic(
                    `      Note: ${changed.length} uncommitted change(s) appeared while the check ran and are not in this push (only the last commit is): ${changed
                        .slice(0, 5)
                        .map((line) => line.slice(3))
                        .join(", ")}${changed.length > 5 ? ", ..." : ""}`,
                )
            }
            return
        }
        const errors = firstErrors(redact(result.output, secrets), CHECK_ERROR_LINES)
        throw new CliError(
            `Stopped before merging: \`npm run check\` failed (exited ${result.status ?? `on ${result.signal ?? "a signal"}`}, ${seconds} s), so nothing was committed, opened or merged. ` +
                `Fix these, commit, and push again${errors.length > 0 ? ":\n" + errors.map((line) => `  ${line}`).join("\n") : "."}\n` +
                `(To push anyway, without the check: ${rerunWithoutCheck})`,
            EXIT_FAILURE,
            "CHECK_FAILED",
            { kind: "run_command", value: "npm run check" },
            { check: "npm run check", exitCode: result.status, seconds, errors, pushWithoutCheck: rerunWithoutCheck },
        )
    })
}

/** Lines of `git status --porcelain` that are work push would leave behind (the CLI's own link folder is not). */
export function uncommittedChanges(porcelain: string): string[] {
    return porcelain
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .filter((line) => !/^.. "?\.spaceboy\//.test(line))
}

/** The folder's uncommitted changes now (empty when git cannot tell). */
export function uncommittedChangesIn(source: string): string[] {
    const status = spawnSync("git", ["-C", source, "status", "--porcelain"], { encoding: "utf8" })
    return status.status === 0 ? uncommittedChanges(status.stdout) : []
}

/**
 * The lines that name problems (`error`, `ERR!`, a `file(line,col)` or
 * `file:line:col` location), first ones first; the output's tail when none
 * match. Escape sequences removed.
 */
export function firstErrors(output: string, limit: number): string[] {
    const lines = output
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.trim().length > 0)
    const errorLike = lines.filter((line) => /\berror\b|ERR!|\(\d+,\d+\)|:\d+:\d+/i.test(line))
    return (errorLike.length > 0 ? errorLike : lines.slice(-limit)).slice(0, limit)
}

/**
 * The project's latest merged push, when it merged exactly this tree (the
 * same `git archive` of the same commit) AND that merge is still the head of
 * the hosted main: pushing it again would open a second pull request for
 * nothing new, and deploying main deploys exactly this tree. When main has
 * moved since (another commit landed), or its head is unknown, this returns
 * undefined and the push goes through as usual. Only the newest accepted
 * adoption counts.
 */
export function alreadyMergedAdoption(adoptions: GqlRepoAdoption[], archiveSha256: string, mainHeadSha: string | null): GqlRepoAdoption | undefined {
    const accepted = adoptions
        .filter((entry) => entry.status === "ACCEPTED")
        .sort((a, b) => Date.parse(b.createdTime) - Date.parse(a.createdTime))
    const latest = accepted[0]
    if (latest === undefined || latest.archiveSha256 !== archiveSha256 || !latest.commitSha || !mainHeadSha) {
        return undefined
    }
    const same = mainHeadSha.startsWith(latest.commitSha) || latest.commitSha.startsWith(mainHeadSha)
    return same ? latest : undefined
}
