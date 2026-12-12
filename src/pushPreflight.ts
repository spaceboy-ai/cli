import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { graphqlRequest, isUnknownInputFieldError, usageBillingRefusalOf } from "./client.js"
import { readConfig } from "./config.js"
import { CliError, EXIT_FAILURE, EXIT_FORBIDDEN, EXIT_PAUSED, TransientApiError } from "./errors.js"
import { GqlRepoAdoption } from "./operations.js"
import { printDiagnostic } from "./output.js"

/**
 * What `spaceboy push` checks before it uploads anything, so that a push
 * whose deploy would be refused, or whose code does not compile, leaves the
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
    nextCommand: string | null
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
        return {
            admitted: false,
            code: refusal?.code ?? error.apiCode ?? null,
            message: error.message,
            nextCommand: refusal?.nextCommand ?? (error.action?.kind === "run_command" ? error.action.value : null),
        }
    }
}

/** Prints the warning (stderr, so --json stdout stays one value). */
export function printDevelopmentDeployWarning(warning: DevelopmentDeployWarning): void {
    printDiagnostic("Warning: a development deploy of this project would be refused right now, so the first `spaceboy push` would stop. Sort it out before writing code.")
    printDiagnostic(warning.message)
    if (warning.nextCommand !== null) {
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

/**
 * The project's own fast check (`npm run check`, when package.json defines
 * a `check` script), run locally before anything is uploaded: a push whose
 * code does not compile used to merge into main and fail in the deploy build
 * minutes later.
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
 */
export function runProjectCheck(options: { source: string; rerunWithoutCheck: string; timeoutSeconds: number; dirty: boolean }): void {
    const { source, rerunWithoutCheck } = options
    const packageJson = join(source, "package.json")
    if (!existsSync(packageJson)) {
        return
    }
    let scripts: Record<string, unknown> = {}
    try {
        scripts = (JSON.parse(readFileSync(packageJson, "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}
    } catch {
        return
    }
    if (typeof scripts["check"] !== "string") {
        return
    }
    if (options.dirty) {
        printDiagnostic(
            "[0/4] Check: not run. `npm run check` checks the working tree, which has uncommitted changes; this push sends the last commit, so the check would judge different code. Commit, then push again to have it checked.",
        )
        return
    }
    printDiagnostic(`[0/4] Check: npm run check (up to ${options.timeoutSeconds} s; skip with --no-check)`)
    const { env, secrets } = checkEnvironment(process.env)
    const startedAt = Date.now()
    const result = spawnSync("npm", ["run", "--silent", "check"], {
        cwd: source,
        encoding: "utf8",
        maxBuffer: CHECK_MAX_OUTPUT_BYTES,
        timeout: options.timeoutSeconds * 1000,
        killSignal: "SIGKILL",
        env,
        // npm is npm.cmd on Windows, which only a shell finds.
        shell: process.platform === "win32",
    })
    const seconds = Math.round((Date.now() - startedAt) / 1000)
    const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code
    if (errorCode === "ETIMEDOUT") {
        throw new CliError(
            `Stopped before uploading: \`npm run check\` was still running after ${options.timeoutSeconds} s, so nothing was committed, opened or merged. ` +
                `If the check is slow, give it longer with --check-timeout <seconds>; if it watches files, it never ends: push without it (${rerunWithoutCheck}).`,
            EXIT_FAILURE,
            "CHECK_TIMEOUT",
            { kind: "run_command", value: rerunWithoutCheck },
            { check: "npm run check", timeoutSeconds: options.timeoutSeconds, pushWithoutCheck: rerunWithoutCheck },
        )
    }
    if (result.error !== undefined) {
        // npm missing, or too much output: the code was not judged.
        printDiagnostic(
            `      WARNING: \`npm run check\` could not be judged (${errorCode ?? result.error.message}); pushing without it. The deploy build still compiles the code.`,
        )
        return
    }
    if (result.status === 0) {
        printDiagnostic(`      passed (${seconds} s)`)
        return
    }
    const output = redact(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, secrets)
    const errors = firstErrors(output, CHECK_ERROR_LINES)
    throw new CliError(
        `Stopped before uploading: \`npm run check\` failed (exited ${result.status ?? `on ${result.signal ?? "a signal"}`}, ${seconds} s), so nothing was committed, opened or merged. ` +
            `Fix these, commit, and push again${errors.length > 0 ? ":\n" + errors.map((line) => `  ${line}`).join("\n") : "."}\n` +
            `(To push anyway, without the check: ${rerunWithoutCheck})`,
        EXIT_FAILURE,
        "CHECK_FAILED",
        { kind: "run_command", value: "npm run check" },
        { check: "npm run check", exitCode: result.status, seconds, errors, pushWithoutCheck: rerunWithoutCheck },
    )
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
