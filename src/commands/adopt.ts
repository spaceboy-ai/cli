import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, createReadStream, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { Readable, Transform } from "node:stream"
import { Command } from "commander"
import { apiRequestTimeouts, graphqlRequest, isUnknownInputFieldError } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    acceptRepoAdoptionMutation,
    cancelRepoAdoptionMutation,
    confirmRepoAdoptionMutation,
    ConfirmRepoAdoptionData,
    createRepoAdoptionMutation,
    CreateRepoAdoptionData,
    GqlRepoAdoption,
    rejectRepoAdoptionMutation,
    repoAdoptionQuery,
    RepoAdoptionData,
    repoAdoptionsQuery,
    RepoAdoptionsData,
    submitRepoAdoptionMutation,
    SubmitRepoAdoptionData,
} from "../operations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printTable } from "../output.js"
import { projectOptionDescription, requireProjectId } from "../projectLink.js"
import { newIdempotencyKey } from "../resolve.js"
import { readThroughApiOutages } from "./deploy.js"

/** Poll cadence for the async preflight/write; tests shrink it. */
/**
 * Adoption status polling. One status read is bounded by
 * apiRequestTimeouts.statusMs; `outageMinutes` is how long a wait rides out failed reads before it stops
 * and names the command that picks the adoption up again.
 */
export const adoptionPolling = { intervalMs: 3_000, maxPolls: 600, outageMinutes: 15 }

/**
 * `spaceboy projects adopt` and `spaceboy projects adoption …`: bring an
 * existing kernel-shaped codebase into a project as one commit + pull
 * request (docs/plans/adopt-existing-repo.md).
 *
 * Exit codes: 0 success (report printed; with --dry-run nothing is
 * written), 1 preflight blocked / write failed / warnings need
 * acknowledging, 2 usage, 3 auth, 4 permission or plan.
 */
export function registerAdoptCommands(projects: Command, program: Command): void {
    const wantsJson = (): boolean => program.opts<{ json?: boolean }>().json === true

    projects
        .command("adopt")
        .description(
            "Adopt an existing kernel-shaped codebase into a project as one commit + pull request (preflight first)",
        )
        .option(
            "--project <projectId>",
            "The project whose repository receives the tree (default: the --source folder's `spaceboy init` link)",
        )
        .requiredOption(
            "--source <path>",
            "A git checkout (its committed HEAD is packed: tracked files only) or a .tar.gz archive",
        )
        .option("--dry-run", "Upload and run the preflight only; print the report and write nothing")
        .option("--acknowledge <digest>", "Acknowledge a preflight report with warnings (its digest)")
        .option("--label <text>", "Label for the source (default: <dir>@<short sha>)")
        .option("--kernel-base <sha>", "Kernel commit the tree was copied from, recorded for kernel refreshes")
        .action(async (options: AdoptOptions) => {
            const json = wantsJson()
            // A .tar.gz source has no folder of its own: resolve from its directory.
            const linkDir = statSync(resolve(options.source), { throwIfNoEntry: false })?.isDirectory()
                ? resolve(options.source)
                : undefined
            const preflighted = await startAdoption({
                ...options,
                project: requireProjectId(options.project, linkDir),
            })
            await finishAdoption(preflighted, { ...options, json })
        })

    const adoption = projects.command("adoption").description("Inspect and drive a repository adoption")

    adoption
        .command("list")
        .description("Adoptions of a project, newest first")
        .option("--project <projectId>", projectOptionDescription)
        .action(async (options: { project?: string }) => {
            const data = await graphqlRequest<RepoAdoptionsData>(repoAdoptionsQuery, {
                input: { projectId: requireProjectId(options.project) },
            })
            if (wantsJson()) {
                printJson(data.repoAdoptions)
                return
            }
            printTable(
                ["ID", "STATUS", "SOURCE", "PR", "DEPLOY", "CREATED"],
                data.repoAdoptions.map((entry) => [
                    entry.id,
                    entry.status,
                    entry.sourceLabel ?? "-",
                    entry.prUrl ?? "-",
                    entry.deployId ?? (entry.deployRefusal ? "not made (see show)" : "-"),
                    formatInstant(entry.createdTime),
                ]),
            )
        })

    adoption
        .command("show <adoptionId>")
        .description("One adoption with its preflight report")
        .action(async (adoptionId: string) => {
            const data = await graphqlRequest<RepoAdoptionData>(repoAdoptionQuery, { input: { adoptionId } })
            if (wantsJson()) {
                printJson(data.repoAdoption)
                return
            }
            printAdoption(data.repoAdoption)
        })

    adoption
        .command("confirm <adoptionId>")
        .description("Write a preflighted adoption as one commit + pull request")
        .option("--acknowledge <digest>", "The report digest, required when the report has warnings")
        .action(async (adoptionId: string, options: { acknowledge?: string }) => {
            const data = await graphqlRequest<RepoAdoptionData>(repoAdoptionQuery, { input: { adoptionId } })
            await finishAdoption(data.repoAdoption, { acknowledge: options.acknowledge, json: wantsJson() })
        })

    for (const [verb, mutation, description] of [
        ["accept", acceptRepoAdoptionMutation, "Merge the adoption pull request into main"],
        ["reject", rejectRepoAdoptionMutation, "Close the adoption pull request and delete its branch"],
    ] as const) {
        adoption
            .command(`${verb} <adoptionId>`)
            .description(description)
            .action(async (adoptionId: string) => {
                const data = await graphqlRequest<Record<string, GqlRepoAdoption>>(mutation, { input: { adoptionId } })
                const result = Object.values(data)[0]
                if (!result) {
                    throw new CliError("The API returned no adoption.")
                }
                if (wantsJson()) {
                    printJson(result)
                    return
                }
                printLine(`${result.id}: ${result.status}${result.prUrl ? ` (${result.prUrl})` : ""}`)
            })
    }

    adoption
        .command("cancel [adoptionId]")
        .description(
            "Cancel an adoption before anything is written. Without an id, cancels the project's pending one (the id is in the push error)",
        )
        .option("--project <projectId>", projectOptionDescription)
        .action(async (adoptionId: string | undefined, options: { project?: string }) => {
            let id = adoptionId
            if (id === undefined) {
                const projectId = requireProjectId(options.project, undefined, "<adoptionId>")
                const data = await graphqlRequest<RepoAdoptionsData>(repoAdoptionsQuery, { input: { projectId } })
                const cancellable = data.repoAdoptions.filter((entry) => cancellableAdoptionStatuses.has(entry.status))
                if (cancellable.length === 0) {
                    throw new CliError(
                        `Project ${projectId} has no adoption that can be cancelled (only AWAITING_UPLOAD, AWAITING_CONFIRMATION and BLOCKED can). List them with: spaceboy projects adoption list --project ${projectId}`,
                    )
                }
                id = cancellable[0]!.id
            } else if (options.project !== undefined) {
                const current = (await graphqlRequest<RepoAdoptionData>(repoAdoptionQuery, { input: { adoptionId: id } })).repoAdoption
                if (current.projectId !== options.project) {
                    throw new CliError(`Adoption ${id} belongs to project ${current.projectId}, not ${options.project}.`, EXIT_USAGE)
                }
            }
            const result = await cancelAdoption(id)
            if (wantsJson()) {
                printJson(result)
                return
            }
            printLine(`${result.id}: ${result.status}`)
        })
}

interface AdoptOptions {
    project?: string
    source: string
    dryRun?: boolean
    acknowledge?: string
    label?: string
    kernelBase?: string
}

/**
 * Pack, create, upload and submit; returns the adoption once the preflight
 * has finished (AWAITING_CONFIRMATION, BLOCKED or FAILED). Shared by
 * `projects adopt` and `push`.
 */
export async function startAdoption(options: {
    project: string
    source: string
    label?: string
    kernelBase?: string
    /** Already packed by the caller (push compares it with what is merged); cleaned up here. */
    packed?: PackedSource
}): Promise<GqlRepoAdoption> {
    const packed = options.packed ?? packSource(options.source)
    try {
        const label = options.label ?? packed.label
        const created = await graphqlRequest<CreateRepoAdoptionData>(createRepoAdoptionMutation, {
            input: {
                fields: {
                    projectId: options.project,
                    archiveByteSize: packed.byteSize,
                    archiveSha256: packed.sha256,
                    ...(label ? { sourceLabel: label } : {}),
                    ...(options.kernelBase ? { kernelBaseRef: options.kernelBase } : {}),
                },
                idempotencyKey: newIdempotencyKey(),
            },
        })
        const adoptionId = created.createRepoAdoption.adoption.id
        printDiagnostic(
            `Uploading ${formatMiB(packed.byteSize)} (${packed.description}) for adoption ${adoptionId}...`,
        )
        await uploadArchive(adoptionId, created.createRepoAdoption.uploadUrl, packed.path, packed.byteSize)
        const submitted = await graphqlRequest<SubmitRepoAdoptionData>(submitRepoAdoptionMutation, {
            input: { adoptionId },
        })
        printDiagnostic("Running the preflight...")
        return await waitWhile(submitted.submitRepoAdoption, ["AWAITING_UPLOAD", "VALIDATING"])
    } finally {
        packed.cleanup()
    }
}

/**
 * Confirm a preflighted adoption and follow the write to its pull request.
 * With deployAfterAccept (`push`), accepting the merge then requests that
 * deploy on the server; an older server that does not know the field is
 * asked again without it (the CLI's own deploy call covers it there).
 */
export async function confirmAdoption(
    adoption: GqlRepoAdoption,
    acknowledge?: string,
    deployAfterAccept?: "DEVELOPMENT",
): Promise<GqlRepoAdoption> {
    const input = { adoptionId: adoption.id, ...(acknowledge ? { acknowledgedReportDigest: acknowledge } : {}) }
    const confirm = (withIntent: boolean) =>
        graphqlRequest<ConfirmRepoAdoptionData>(confirmRepoAdoptionMutation, {
            input: { ...input, ...(withIntent && deployAfterAccept ? { deployAfterAccept } : {}) },
        })
    const confirmed = await confirm(true).catch((error: unknown) => {
        if (deployAfterAccept !== undefined && isUnknownInputFieldError(error, "deployAfterAccept")) {
            return confirm(false)
        }
        throw error
    })
    printDiagnostic("Writing the adoption commit and pull request...")
    const written = await waitWhile(confirmed.confirmRepoAdoption, ["WRITING"])
    if (written.status !== "AWAITING_REVIEW") {
        throw new CliError(`The adoption write ended ${written.status}: ${written.failureReason ?? "unknown reason"}`, EXIT_FAILURE, undefined, undefined, written)
    }
    return written
}

/** The states the server lets an adoption be cancelled from: nothing has been written yet. */
export const cancellableAdoptionStatuses = new Set(["AWAITING_UPLOAD", "AWAITING_CONFIRMATION", "BLOCKED"])

/** Cancel an adoption that has written nothing, releasing the project's one adoption slot. */
export async function cancelAdoption(adoptionId: string): Promise<GqlRepoAdoption> {
    const data = await graphqlRequest<Record<string, GqlRepoAdoption>>(cancelRepoAdoptionMutation, { input: { adoptionId } })
    const result = Object.values(data)[0]
    if (!result) {
        throw new CliError("The API returned no adoption.")
    }
    return result
}

/** Merge an adoption's pull request into main. */
export async function acceptAdoption(adoptionId: string): Promise<GqlRepoAdoption> {
    const data = await graphqlRequest<Record<string, GqlRepoAdoption>>(acceptRepoAdoptionMutation, { input: { adoptionId } })
    const result = Object.values(data)[0]
    if (!result) {
        throw new CliError("The API returned no adoption.")
    }
    return result
}

/**
 * The exact `kernel upgrade` command when the preflight refused the tree for
 * an older kernel contract than the project's starter; undefined otherwise
 * (a newer tree cannot be upgraded backwards).
 */
export function starterUpgradeCommand(
    report: NonNullable<GqlRepoAdoption["report"]>,
    options: { project?: string; source: string },
): string | undefined {
    const refused = report.findings.some((finding) => finding.rule === "kernel.contract_version_unsupported")
    const tree = report.kernelContractVersion
    const starter = report.templateKernelContractVersion
    if (!refused || tree === null || starter === null || tree >= starter) {
        return undefined
    }
    const parts = ["spaceboy kernel upgrade"]
    if (options.project !== undefined) {
        parts.push(`--project ${options.project}`)
    }
    if (options.source !== ".") {
        parts.push(`--source ${options.source}`)
    }
    return parts.join(" ")
}

/**
 * Shared tail of `adopt` and `adoption confirm`: given a preflighted
 * adoption, stop on a blocked report, stop on --dry-run, require the digest
 * for warnings, otherwise confirm and follow the write to the pull request.
 */
async function finishAdoption(
    adoption: GqlRepoAdoption,
    options: { dryRun?: boolean; acknowledge?: string; json: boolean },
): Promise<void> {
    const report = adoption.report
    if (adoption.status === "FAILED") {
        throw new CliError(`The adoption failed: ${adoption.failureReason ?? "unknown reason"}`, EXIT_FAILURE, undefined, undefined, adoption)
    }
    if (report === null) {
        throw new CliError(`The adoption is ${adoption.status} and has no preflight report.`)
    }
    if (!options.json) {
        printReport(report)
    }
    if (adoption.status === "BLOCKED") {
        const upgrade = starterUpgradeCommand(report, { project: adoption.projectId, source: "." })
        throw new CliError(
            upgrade !== undefined
                ? `The tree is on an older starter than this project; nothing was written. In your checkout run: ${upgrade} --plan (every file it touches, nothing changed), then ${upgrade}, resolve what it lists, commit, and adopt again.`
                : "The preflight found blocking errors; nothing was written. Fix them and run adopt again.",
            EXIT_FAILURE,
            undefined,
            upgrade !== undefined ? { kind: "run_command", value: upgrade } : undefined,
            adoption,
        )
    }
    if (adoption.status !== "AWAITING_CONFIRMATION") {
        if (options.json) {
            printJson(adoption)
        } else {
            printLine(`Adoption ${adoption.id} is ${adoption.status}.`)
        }
        return
    }
    if (options.dryRun) {
        if (options.json) {
            printJson(adoption)
        } else {
            printLine("")
            printLine(`Dry run: nothing was written. Adoption ${adoption.id} waits for confirmation:`)
            printLine(
                `  spaceboy projects adoption confirm ${adoption.id}${report.verdict === "NEEDS_ACKNOWLEDGEMENT" ? ` --acknowledge ${report.digest}` : ""}`,
            )
            printLine(`  spaceboy projects adoption cancel ${adoption.id}`)
        }
        return
    }
    if (report.verdict === "NEEDS_ACKNOWLEDGEMENT" && options.acknowledge !== report.digest) {
        throw new CliError(
            options.acknowledge
                ? "--acknowledge does not match this report's digest; review the report again."
                : `The preflight report has warnings. Review them, then run: spaceboy projects adoption confirm ${adoption.id} --acknowledge ${report.digest}`,
            EXIT_FAILURE,
            undefined,
            { kind: "run_command", value: `spaceboy projects adoption confirm ${adoption.id} --acknowledge ${report.digest}` },
            adoption,
        )
    }
    const written = await confirmAdoption(adoption, options.acknowledge)
    if (options.json) {
        printJson(written)
        return
    }
    printLine("")
    printLine(`Pull request: ${written.prUrl ?? "-"} (branch ${written.branch ?? "-"}, commit ${written.commitSha ?? "-"})`)
    printLine(`Review it, then: spaceboy projects adoption accept ${written.id}`)
}

async function waitWhile(adoption: GqlRepoAdoption, statuses: string[]): Promise<GqlRepoAdoption> {
    let current = adoption
    for (let poll = 0; statuses.includes(current.status); poll += 1) {
        if (poll >= adoptionPolling.maxPolls) {
            throw new CliError(`Timed out waiting for adoption ${current.id} (still ${current.status}); check it later with: spaceboy projects adoption show ${current.id}`)
        }
        await new Promise((resolveSleep) => setTimeout(resolveSleep, adoptionPolling.intervalMs))
        const adoptionId = current.id
        const lastStatus = current.status
        current = (
            await readThroughApiOutages(
                () =>
                    graphqlRequest<RepoAdoptionData>(
                        repoAdoptionQuery,
                        { input: { adoptionId } },
                        { timeoutMs: apiRequestTimeouts.statusMs },
                    ),
                `Adoption ${adoptionId}`,
                Date.now() + adoptionPolling.outageMinutes * 60_000,
                (last) => adoptionUnreadable(adoptionId, lastStatus, last.message),
            )
        ).repoAdoption
    }
    return current
}

/**
 * The adoption keeps going on the server while the CLI cannot read it; the
 * error says so and names the command that shows where it got to.
 */
function adoptionUnreadable(adoptionId: string, lastStatus: string, reason: string): CliError {
    const show = `spaceboy projects adoption show ${adoptionId}`
    return new CliError(
        `Could not read adoption ${adoptionId} for ${adoptionPolling.outageMinutes} minutes (${reason}). ` +
            `Its last known status was ${lastStatus}; it carries on on the server. See where it got to with: ${show}`,
        EXIT_FAILURE,
        "ADOPTION_STATUS_UNKNOWN",
        { kind: "run_command", value: show },
        { adoptionId, lastKnownStatus: lastStatus },
    )
}

export function printReport(report: NonNullable<GqlRepoAdoption["report"]>): void {
    printLine(`Preflight verdict: ${report.verdict}`)
    printLine(`Report digest:     ${report.digest}`)
    printLine(
        `Tree:              ${report.fileCount} files, ${formatMiB(report.totalBytes)}, ${report.symlinkCount} symlinks, ${report.executableCount} executables`,
    )
    printLine(
        `Kernel contract:   v${report.kernelContractVersion ?? "?"} (template v${report.templateKernelContractVersion ?? "?"}); stamp ${report.templateRef ?? "-"}`,
    )
    printLine("")
    printTable(
        ["RULE", "COUNT"],
        report.ruleCounts.map((entry) => [entry.rule, String(entry.count)]),
    )
    for (const severity of ["BLOCKING", "WARNING"] as const) {
        const items = report.findings.filter((finding) => finding.severity === severity)
        if (items.length === 0) {
            continue
        }
        printLine("")
        printLine(`${severity}:`)
        for (const finding of items) {
            const where = finding.path ? `${finding.path}${finding.line ? `:${finding.line}` : ""}` : "-"
            printLine(`  ${finding.rule}  ${where}  ${finding.message}`)
        }
    }
    if (report.kernelDriftPaths.length > 0) {
        printLine("")
        printLine(`Kernel files a later kernel refresh will touch (${report.kernelDriftPaths.length}):`)
        for (const driftPath of report.kernelDriftPaths) {
            printLine(`  ${driftPath}`)
        }
    }
    if (report.templateModifiedPaths && report.templateModifiedPaths.length > 0) {
        printLine("")
        printLine(`Template files changed outside refresh-managed surfaces, owned by the project from now on (${report.templateModifiedPaths.length}):`)
        for (const modified of report.templateModifiedPaths) {
            printLine(`  ${modified}`)
        }
    }
    if (report.templateDeletedPaths && report.templateDeletedPaths.length > 0) {
        printLine("")
        printLine(`Template files the adoption removes (${report.templateDeletedPaths.length}):`)
        for (const deleted of report.templateDeletedPaths) {
            printLine(`  ${deleted}`)
        }
    }
    if (report.findingsTruncated) {
        printLine("")
        printLine("(The findings list is capped; the counts above cover every finding.)")
    }
}

/**
 * The deploy a push asked for after its merge: the deploy, or why it was not
 * made (a gate's refusal, or the server giving up after two hours), which is
 * where it shows when no CLI was attached. Undefined: no deploy was asked for.
 */
export function adoptionDeployLine(adoption: GqlRepoAdoption): string | undefined {
    if (adoption.deployId) {
        return adoption.deployId
    }
    if (adoption.deployRefusal) {
        return `not made: ${adoption.deployRefusal}`
    }
    return adoption.status === "ACCEPTED" && adoption.deployTarget ? "owed (the server is requesting it)" : undefined
}

function printAdoption(adoption: GqlRepoAdoption): void {
    printLine(`ID:        ${adoption.id}`)
    printLine(`Status:    ${adoption.status}`)
    printLine(`Source:    ${adoption.sourceLabel ?? "-"}`)
    printLine(`Kernel:    base ${adoption.kernelBaseRef ?? "-"}, stamp ${adoption.templateRef ?? "-"}`)
    printLine(`PR:        ${adoption.prUrl ?? "-"}`)
    if (adoption.failureReason) {
        printLine(`Failure:   ${adoption.failureReason}`)
    }
    const deploy = adoptionDeployLine(adoption)
    if (deploy !== undefined) {
        printLine(`Deploy:    ${deploy}`)
    }
    if (adoption.report) {
        printLine("")
        printReport(adoption.report)
    }
}

export interface PackedSource {
    path: string
    byteSize: number
    sha256: string
    label: string | undefined
    description: string
    cleanup: () => void
}

/**
 * A git checkout is packed with `git archive HEAD` (tracked, committed files
 * only — ignored .env files and history can never ride along); an existing
 * .tar.gz is used as-is. Plain directories are refused: walking them would
 * pick up ignored files.
 */
export function packSource(source: string, options: { dirtyNote?: boolean } = {}): PackedSource {
    const sourcePath = resolve(source)
    if (!existsSync(sourcePath)) {
        throw new CliError(`--source not found: ${source}`, EXIT_USAGE)
    }
    if (statSync(sourcePath).isFile()) {
        if (!/\.(?:tar\.gz|tgz)$/.test(sourcePath)) {
            throw new CliError("--source must be a git checkout or a .tar.gz / .tgz archive.", EXIT_USAGE)
        }
        return { ...describeFile(sourcePath), label: undefined, description: basename(sourcePath), cleanup: () => undefined }
    }
    let head: string
    try {
        head = execFileSync("git", ["-C", sourcePath, "rev-parse", "--verify", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    } catch {
        throw new CliError(
            `${source} is not a git checkout with a commit. Pass a git checkout (its HEAD is packed) or a .tar.gz archive of tracked files.`,
            EXIT_USAGE,
        )
    }
    const dirty =
        options.dirtyNote === false
            ? 0
            : execFileSync("git", ["-C", sourcePath, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" })
                  .split("\n")
                  .filter((line) => line.trim().length > 0).length
    if (dirty > 0) {
        printDiagnostic(`Note: ${dirty} uncommitted change(s) in ${source} are not included; only HEAD ${head.slice(0, 8)} is packed.`)
    }
    const scratch = mkdtempSync(join(tmpdir(), "spaceboy-adopt-"))
    const archivePath = join(scratch, "source.tar.gz")
    try {
        execFileSync("git", ["-C", sourcePath, "archive", "--format=tar.gz", "-o", archivePath, "HEAD"], { stdio: ["ignore", "ignore", "pipe"] })
    } catch (error) {
        rmSync(scratch, { recursive: true, force: true })
        throw new CliError(`git archive failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return {
        ...describeFile(archivePath),
        label: `${basename(sourcePath)}@${head.slice(0, 8)}`,
        description: `git archive of ${basename(sourcePath)} at ${head.slice(0, 8)}`,
        cleanup: () => rmSync(scratch, { recursive: true, force: true }),
    }
}

function describeFile(filePath: string): { path: string; byteSize: number; sha256: string } {
    const hash = createHash("sha256")
    // Chunked read keeps memory flat for a few hundred MB.
    const fd = openSync(filePath, "r")
    const chunk = Buffer.alloc(1024 * 1024)
    let byteSize = 0
    try {
        for (;;) {
            const read = readSync(fd, chunk, 0, chunk.length, null)
            if (read === 0) {
                break
            }
            hash.update(chunk.subarray(0, read))
            byteSize += read
        }
    } finally {
        closeSync(fd)
    }
    return { path: filePath, byteSize, sha256: hash.digest("hex") }
}

/**
 * Waits before each retry of the archive PUT. The signed URL accepts the
 * same object again until it expires (2 hours), so a retry is a plain
 * overwrite; the preflight later checks the bytes against the sha256 the
 * adoption was created with. Mutable for tests.
 */
export const uploadRetryDelaysMs: number[] = [2_000, 5_000, 15_000]

/**
 * The archive upload's own bound, separate from `--timeout` (which is the
 * deploy wait): an attempt is abandoned when no byte has moved, and no
 * response has come, for this long. A slow but moving upload is never cut
 * off. With the retries, an upload that never gets through ends the command
 * in about 4 x this plus the waits above. Mutable for tests.
 */
export const uploadStallTimeoutMs = { value: 60_000 }

/** Statuses worth another attempt: timeouts, throttling, server-side failures. */
function isRetryableUploadStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500
}

async function uploadArchive(adoptionId: string, uploadUrl: string, archivePath: string, byteSize: number): Promise<void> {
    if (uploadUrl.length === 0) {
        throw new CliError("The API returned no upload URL; the adoption is past its upload stage.")
    }
    const attempts = uploadRetryDelaysMs.length + 1
    for (let attempt = 1; ; attempt++) {
        let failure: string
        try {
            const response = await putArchiveOnce(uploadUrl, archivePath, byteSize)
            if (response.ok) {
                return
            }
            if (!isRetryableUploadStatus(response.status)) {
                throw new CliError(`Archive upload failed with HTTP ${response.status}. ${uploadNotMergedNote(adoptionId)}`, EXIT_FAILURE, undefined, cancelAction(adoptionId))
            }
            failure = `HTTP ${response.status}`
        } catch (error) {
            if (error instanceof CliError) {
                throw error
            }
            failure = error instanceof Error ? error.message : String(error)
        }
        if (attempt >= attempts) {
            throw new CliError(
                `Archive upload for adoption ${adoptionId} failed after ${attempts} attempts: ${failure}. ${uploadNotMergedNote(adoptionId)}`,
                EXIT_FAILURE,
                undefined,
                cancelAction(adoptionId),
                { adoptionId },
            )
        }
        const delayMs = uploadRetryDelaysMs[attempt - 1] ?? 0
        printDiagnostic(`Archive upload attempt ${attempt} failed (${failure}); retrying in ${Math.round(delayMs / 1000)}s.`)
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs))
    }
}

function cancelAction(adoptionId: string): { kind: "run_command"; value: string } {
    return { kind: "run_command", value: `spaceboy projects adoption cancel ${adoptionId}` }
}

function uploadNotMergedNote(adoptionId: string): string {
    return `Nothing was merged. Cancel the adoption with: spaceboy projects adoption cancel ${adoptionId} (or just run the same command again, which retries with a fresh upload).`
}

/**
 * One PUT of the archive, abandoned when it stalls: the timer restarts every
 * time the file stream hands over a chunk, and again once the whole body is
 * sent (the response is then awaited under the same bound).
 */
async function putArchiveOnce(uploadUrl: string, archivePath: string, byteSize: number): Promise<Response> {
    const stallMs = uploadStallTimeoutMs.value
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const arm = (): void => {
        clearTimeout(timer)
        timer = setTimeout(
            () => controller.abort(new Error(`no progress for ${Math.max(1, Math.round(stallMs / 1000))}s`)),
            stallMs,
        )
    }
    const source = createReadStream(archivePath)
    const progress = new Transform({
        transform(chunk, _encoding, done) {
            arm()
            done(null, chunk)
        },
        flush(done) {
            arm()
            done()
        },
    })
    source.on("error", (error) => progress.destroy(error))
    source.pipe(progress)
    arm()
    try {
        return await fetch(uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": "application/gzip", "Content-Length": String(byteSize) },
            body: Readable.toWeb(progress) as unknown as ReadableStream,
            duplex: "half",
            signal: controller.signal,
        } as RequestInit)
    } catch (error) {
        if (controller.signal.aborted) {
            const reason: unknown = controller.signal.reason
            throw new Error(reason instanceof Error ? reason.message : "timed out")
        }
        throw error
    } finally {
        clearTimeout(timer)
        source.destroy()
        progress.destroy()
    }
}

function formatMiB(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
