import { rememberAcknowledged, remembered as rememberedWarnings } from "../acknowledgements.js"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { environmentNotice } from "../config.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE, TransientApiError } from "../errors.js"
import {
    CurrentUserData,
    GqlRepoAdoption,
    RepoAdoptionData,
    RepoAdoptionsData,
    cancelRepoAdoptionMutation,
    currentUserQuery,
    repoAdoptionQuery,
    repoAdoptionsQuery,
} from "../operations.js"
import { describeMainChecks, MainChecks, readMainChecks } from "../mainChecks.js"
import { printDiagnostic, printJson, printLine, printSuccess } from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { describeStarterMove } from "../starterMove.js"
import { acceptAdoption, cancelAdoption, cancellableAdoptionStatuses, confirmAdoption, packSource, printReport, starterUpgradeCommand, startAdoption } from "./adopt.js"
import {
    DEFAULT_CHECK_TIMEOUT_SECONDS,
    alreadyMergedAdoption,
    refuseWhenDeployWouldBeRefused,
    runProjectCheck,
    stopProjectChecks,
    uncommittedChanges,
} from "../pushPreflight.js"
import {
    connectionsHint,
    deployEndpoints,
    deployNotices,
    describeDeployFailure,
    parseTarget,
    printDeployNotices,
    printDeployOutcome,
    printDeploys,
    printEndpoints,
    requestDeployQueued,
    waitForDeploy,
} from "./deploy.js"

/**
 * `spaceboy push`: the one-step path from a local checkout to a URL. It
 * runs the same steps as `projects adopt` → `adoption confirm` →
 * `adoption accept` → `deploy`, stopping (nothing merged) when the
 * preflight blocks or has warnings that were not acknowledged.
 */
export function registerPushCommands(program: Command): void {
    program
        .command("push")
        .description(
            "Ship new commits from this folder (deploy only redeploys what is already hosted): preflight, merge into main, deploy to development, print the URL",
        )
        .option("--project <projectId>", "Project (default: the folder's `spaceboy init` link)")
        .option("--source <path>", "Git checkout to push (committed files only)", ".")
        .option("--target <target>", "Deploy target after the merge: development or production", "development")
        .option("--no-deploy", "Stop after merging into main")
        .option("--acknowledge <digest>", "Accept a preflight report that has warnings (its digest)")
        .option("--timeout <minutes>", "How long to wait for the deploy", "30")
        .option("--allow-dirty", "Push even though the folder has uncommitted changes (they are NOT included)")
        .option("--yes", "Same as --allow-dirty")
        .option("--no-check", "Skip the project's `npm run check` (it runs alongside the upload; the merge waits for it)")
        .option("--check-timeout <seconds>", "How long `npm run check` may run before the push stops", String(DEFAULT_CHECK_TIMEOUT_SECONDS))
        .option(
            "--no-wait",
            "Return as soon as the deploy is requested, with its id; follow it with `spaceboy deploys wait <deployId>`",
        )
        .option("--verbose", "List every informational preflight note (by default they are counted in one line)")
        .action(
            async (options: {
                project?: string
                source: string
                target: string
                deploy: boolean
                acknowledge?: string
                timeout: string
                allowDirty?: boolean
                yes?: boolean
                check: boolean
                checkTimeout: string
                wait: boolean
                verbose?: boolean
            }) => {
                // The project's check runs detached while the push goes on: whatever
                // ends the push (an error before the check is waited for
                // included), the check ends with it.
                try {
                    const json = program.opts<{ json?: boolean }>().json === true
                    const source = resolve(options.source)
                    const projectId = requireProjectId(options.project, source)
                    const target = parseTarget(options.target)
                    const notice = environmentNotice()
                    if (notice !== undefined) {
                        printDiagnostic(notice)
                    }
                    const dirty = refuseOrWarnOnUncommittedChanges(source, options.allowDirty === true || options.yes === true, options)

                    const adoptions = await refuseOnPendingAdoption(projectId)

                    // Everything knowable before a write is checked here, before
                    // the upload: a refused push leaves the hosted repository
                    // untouched (no commit, no pull request, no merge).
                    const admission = options.deploy ? await refuseWhenDeployWouldBeRefused({ projectId, target, source }) : { mainHeadSha: null }
                    // The project's check runs alongside the packing, the upload
                    // and the server's preflight; only the first write that
                    // counts (the commit and pull request, then the merge) waits
                    // for it. A failing check cancels the uploaded adoption.
                    let check: ConcurrentCheck = { settled: Promise.resolve(undefined), gate: async () => undefined }
                    if (options.check) {
                        const timeoutSeconds = Number(options.checkTimeout)
                        if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
                            throw new CliError("--check-timeout must be a number of seconds above 0.", EXIT_USAGE)
                        }
                        check = concurrentCheck(runProjectCheck({ source, rerunWithoutCheck: pushCommand(options, "--no-check"), timeoutSeconds, dirty }))
                    }

                    // No uncommitted-changes note from packing: the folder was
                    // judged above, and the check (still running) may be writing
                    // to it; runProjectCheck says what it left once it is done.
                    const packed = packSource(source, { dirtyNote: false })
                    // Only while main's head is still that merge: otherwise main
                    // holds something else and this tree is pushed as usual.
                    const merged = alreadyMergedAdoption(adoptions, packed.sha256, admission.mainHeadSha)
                    if (merged !== undefined) {
                        packed.cleanup()
                        await check.gate()
                        await pushAlreadyMerged({ json, projectId, target, options, merged })
                        return
                    }

                    printDiagnostic("[1/4] Upload and preflight")
                    const preflighted = await uploadUnlessCheckFails(startAdoption({ project: projectId, source, packed }), check)
                    const report = preflighted.report
                    if (preflighted.status === "FAILED" || report === null) {
                        throw new CliError(
                            `The preflight failed: ${preflighted.failureReason ?? preflighted.status}`,
                            EXIT_FAILURE,
                            undefined,
                            undefined,
                            compactAdoption(preflighted),
                        )
                    }
                    if (preflighted.status === "BLOCKED") {
                        if (!json) {
                            printReport(report)
                        }
                        const upgrade = starterUpgradeCommand(report, options)
                        throw new CliError(
                            upgrade !== undefined
                                ? `The tree is on an older starter than this project (kernel contract v${report.kernelContractVersion} vs v${report.templateKernelContractVersion}); nothing was merged. See every file the upgrade touches with: ${upgrade} --plan; then run ${upgrade}, resolve what it lists, commit, and push again.`
                                : "The preflight found blocking problems (listed above); nothing was merged. Fix them, commit, and push again.",
                            EXIT_FAILURE,
                            undefined,
                            upgrade !== undefined ? { kind: "run_command", value: upgrade } : undefined,
                            compactAdoption(preflighted),
                        )
                    }
                    // Warnings accepted on an earlier push (the same findings in the
                    // same files; secret-shaped ones only, kept in the CLI state folder) are not asked
                    // again; any new or changed finding still stops the push.
                    const rememberedFindings =
                        report.verdict === "NEEDS_ACKNOWLEDGEMENT" && options.acknowledge === undefined
                            ? rememberedWarnings(projectId, report)
                            : undefined
                    const remembered = rememberedFindings !== undefined
                    if (rememberedFindings !== undefined) {
                        const files = [...new Set(rememberedFindings.map((finding) => finding.path ?? "-"))]
                        printDiagnostic(
                            `      ${rememberedFindings.length} secret-shaped warning(s) already acknowledged on an earlier push, unchanged; continuing (${files.join(", ")}).`,
                        )
                    }
                    const acknowledgement = remembered ? report.digest : options.acknowledge
                    if (report.verdict === "NEEDS_ACKNOWLEDGEMENT" && acknowledgement !== report.digest) {
                        if (!json) {
                            printReport(report)
                        }
                        // Release the project's one active-adoption slot, so the
                        // `push --acknowledge` suggested below can start a fresh
                        // adoption of the same tree (the digest is a function of
                        // the tree, so it matches again).
                        await graphqlRequest(cancelRepoAdoptionMutation, { input: { adoptionId: preflighted.id } })
                        const again = pushCommand(options, `--acknowledge ${report.digest}`)
                        if (!json) {
                            printLine("")
                            printLine(warningSummary(report, preflighted.id))
                        }
                        throw new CliError(
                            `The preflight has warnings; nothing was merged (adoption ${preflighted.id} cancelled). If they are fine, run: ${again}`,
                            EXIT_FAILURE,
                            undefined,
                            { kind: "run_command", value: again },
                            compactAdoption(preflighted),
                        )
                    }

                    printDiagnostic("[2/4] Commit and pull request")
                    // A development deploy is recorded with the confirmation, so the
                    // server requests it when it accepts the merge: a CLI that dies
                    // after the merge strands nothing. (Production is never
                    // deployed by the server for a push; the CLI asks below.)
                    const written = await confirmAdoption(
                        preflighted,
                        report.verdict === "NEEDS_ACKNOWLEDGEMENT" ? acknowledgement : undefined,
                        options.deploy && target === "DEVELOPMENT" ? "DEVELOPMENT" : undefined,
                    )
                    if (report.verdict === "NEEDS_ACKNOWLEDGEMENT") {
                        rememberAcknowledged(projectId, report)
                    }
                    printDiagnostic(`      ${written.prUrl ?? "(pull request opened)"}`)

                    printDiagnostic("[3/4] Merge into main")
                    const accepted: GqlRepoAdoption = await acceptAdoption(written.id)
                    if (accepted.status !== "ACCEPTED") {
                        throw new CliError(
                            `The merge did not complete (adoption ${accepted.id} is ${accepted.status}${accepted.failureReason ? `: ${accepted.failureReason}` : ""}).`,
                            EXIT_FAILURE,
                            undefined,
                            undefined,
                            compactAdoption(accepted),
                        )
                    }

                    if (!options.deploy) {
                        const checks = await readMainChecks(projectId)
                        if (json) {
                            printJson({ status: "MERGED", url: null, acknowledgedFromMemory: rememberedFindings?.length ?? 0, adoption: options.verbose === true ? accepted : compactAdoption(accepted), deploy: null, checks })
                        } else {
                            printChecksLine(checks, projectId)
                            printInfoSummary(accepted, options.verbose === true)
                            printSuccess(`Merged into main (${accepted.commitSha ?? accepted.id}). Deploy with: spaceboy deploy --project ${projectId}`)
                            printLine(`Result:     MERGED (not deployed)`)
                        }
                        return
                    }

                    printDiagnostic(`[4/4] Deploy to ${target.toLowerCase()}`)
                    // On a server that requested the deploy itself when it accepted
                    // the merge, this call returns that same deploy.
                    const deployId = await requestDeployQueued({
                        projectId,
                        target,
                        trigger: "CLI_PUSH",
                        pushAdoptionId: accepted.id,
                        queue: true,
                        queueTimeoutMinutes: Number(options.timeout),
                    }).then(
                        (requested) => requested.userDidRequestEnvironmentDeploy.id,
                        (error: unknown) => serverRequestedDeployOrThrow(error, projectId, accepted),
                    )
                    if (!options.wait) {
                        printDeployRequested({ json, deployId, projectId, target, adoption: accepted, verbose: options.verbose === true })
                        return
                    }
                    await followDeploy({
                        json,
                        deployId,
                        projectId,
                        target,
                        timeoutMinutes: Number(options.timeout),
                        adoption: accepted,
                        acknowledgedFromMemory: rememberedFindings?.length ?? 0,
                        verbose: options.verbose === true,
                    })
                } finally {
                    stopProjectChecks()
                }
            },
        )
}

/** The project's check, running while the push uploads. */
export interface ConcurrentCheck {
    /** Resolves when the check ended: with its refusal, or undefined when the push may go on. */
    settled: Promise<unknown>
    /** Waits for the check; throws its refusal. */
    gate: () => Promise<void>
}

/** Wraps a running check so its failure is held (never an unhandled rejection) until the push asks for it. */
export function concurrentCheck(running: Promise<void>): ConcurrentCheck {
    const settled = running.then(
        () => undefined,
        (error: unknown) => error ?? new Error("npm run check failed"),
    )
    return {
        settled,
        gate: async () => {
            const failure = await settled
            if (failure !== undefined) {
                throw failure
            }
        },
    }
}

/**
 * The upload and the server's preflight, then the check's verdict: nothing
 * is committed, opened or merged before both are in. When the check failed,
 * the adoption the upload created is cancelled (it has written nothing) and
 * the check's error is the push's, exactly as when the check ran first.
 * When the upload itself fails, a check still running is stopped, not
 * waited for.
 */
export async function uploadUnlessCheckFails(upload: Promise<GqlRepoAdoption>, check: ConcurrentCheck): Promise<GqlRepoAdoption> {
    let adoption: GqlRepoAdoption | undefined
    try {
        adoption = await upload
    } catch (uploadError) {
        // Nothing was written and the push ends here: a check that already
        // failed is still the push's error, but one still running is not
        // waited for (it is stopped).
        const pending = Symbol("pending")
        const known = await Promise.race([check.settled, Promise.resolve(pending)])
        if (known !== pending && known !== undefined) {
            throw known
        }
        stopProjectChecks()
        throw uploadError
    }
    const failure = await check.settled
    if (failure !== undefined) {
        if (adoption !== undefined && cancellableAdoptionStatuses.has(adoption.status)) {
            await cancelAdoption(adoption.id).catch(() => undefined)
        }
        throw failure
    }
    return adoption
}

/**
 * Waits for the push's deploy and reports it: the result (status and URL)
 * last and marked, or, for a deploy that did not succeed, an error that says
 * the code is merged and what to run after a fix.
 */
async function followDeploy(args: {
    json: boolean
    deployId: string
    projectId: string
    target: "DEVELOPMENT" | "PRODUCTION"
    timeoutMinutes: number
    adoption: GqlRepoAdoption
    acknowledgedFromMemory: number
    verbose: boolean
    alreadyMerged?: boolean
}): Promise<void> {
    const { json, projectId, target, adoption } = args
    const deploy = await waitForDeploy(args.deployId, args.timeoutMinutes)
    // The extras are best-effort reads, each bounded to a few
    // seconds, and run together so the result is not held back.
    // A CI verdict on main, when the repository has one (hosted
    // checks, or the organization's own GitHub), goes with it.
    const [endpoints, notices, checks] = await Promise.all([
        deploy.status === "SUCCEEDED" ? deployEndpoints(deploy) : Promise.resolve(undefined),
        deployNotices(deploy.id),
        readMainChecks(projectId),
    ])
    const url = deploy.status === "SUCCEEDED" ? (deploy.resultUrl ?? endpoints?.appUrl ?? null) : null
    if (json) {
        // The result first: `status` and `url` are what a caller
        // reads; the rest is detail (the preflight's INFO findings
        // are counted, not listed, unless --verbose; see compactAdoption).
        printJson({
            status: deploy.status,
            url,
            deployId: deploy.id,
            ...(args.alreadyMerged === true ? { alreadyMerged: true } : {}),
            acknowledgedFromMemory: args.acknowledgedFromMemory,
            adoption: args.verbose ? adoption : compactAdoption(adoption),
            deploy,
            endpoints: endpoints ?? null,
            checks,
            ...(notices.length > 0 ? { notices } : {}),
            production: target === "DEVELOPMENT" ? productionFollowsMainNotice(projectId) : null,
        })
    } else {
        printChecksLine(checks, projectId)
        if (args.alreadyMerged !== true) {
            printInfoSummary(adoption, args.verbose)
        }
        printDeploys([deploy])
        printDeployOutcome(deploy)
        if (endpoints) {
            printLine("")
            printEndpoints(endpoints)
        }
        printDeployNotices(notices)
    }
    const production = target === "DEVELOPMENT" ? productionFollowsMainNotice(projectId) : undefined
    if (deploy.status !== "SUCCEEDED") {
        const reason = deploy.status === "FAILED" ? describeDeployFailure(deploy) : `Deploy ended ${deploy.status}.`
        const hint = connectionsHint(reason, projectId)
        const next = `The code is merged; after a fix, commit and push again (pushing the same commit again redeploys it without a new pull request), or run: spaceboy deploy --project ${projectId}`
        throw new CliError(`${reason}${hint === undefined ? "" : `\n${hint}.`}\n${next}`, EXIT_FAILURE)
    }
    if (!json) {
        if (production) {
            printLine(`Production: ${production}`)
        }
        // The result is the last thing printed, and marked.
        printLine("")
        printSuccess(`Live: ${url ?? "(see spaceboy deploys)"}`)
        printLine(`Result:     ${deploy.status} (${target.toLowerCase()})`)
        printLine(`URL:        ${url ?? "(see spaceboy deploys)"}`)
    }
}

/**
 * `push --no-wait`: the deploy is requested and runs on its own; say its id
 * and the exact command that follows it (exit 0 only if it SUCCEEDED).
 */
function printDeployRequested(args: {
    json: boolean
    deployId: string
    projectId: string
    target: "DEVELOPMENT" | "PRODUCTION"
    adoption: GqlRepoAdoption
    verbose: boolean
    alreadyMerged?: boolean
}): void {
    const wait = `spaceboy deploys wait ${args.deployId}`
    if (args.json) {
        printJson({
            status: "DEPLOY_REQUESTED",
            url: null,
            deployId: args.deployId,
            next: wait,
            ...(args.alreadyMerged === true ? { alreadyMerged: true } : {}),
            adoption: args.verbose ? args.adoption : compactAdoption(args.adoption),
            production: args.target === "DEVELOPMENT" ? productionFollowsMainNotice(args.projectId) : null,
        })
        return
    }
    if (args.alreadyMerged !== true) {
        printInfoSummary(args.adoption, args.verbose)
    }
    printSuccess(`Deploy ${args.deployId} requested (${args.target.toLowerCase()}); it runs without this command.`)
    printLine(`Result:     DEPLOY_REQUESTED`)
    printLine(`Deploy:     ${args.deployId}`)
    printLine(`Follow it:  ${wait}   (exit 0 when it SUCCEEDED; --json for the deploy record)`)
}

/**
 * The tree being pushed is exactly what the project's latest push merged
 * (a push again after its deploy failed or was refused, say): no second
 * adoption or pull request; the merged commit is deployed again, and the
 * output says so.
 */
async function pushAlreadyMerged(args: {
    json: boolean
    projectId: string
    target: "DEVELOPMENT" | "PRODUCTION"
    options: { deploy: boolean; wait: boolean; timeout: string; verbose?: boolean }
    merged: GqlRepoAdoption
}): Promise<void> {
    const { json, projectId, target, options, merged } = args
    const pr = merged.prUrl ?? (merged.prNumber !== null ? `pull request #${merged.prNumber}` : "its pull request")
    printDiagnostic(
        `This commit is already on main: push ${merged.id} merged the same tree (${pr}, ${merged.createdTime}). ` +
            "No new pull request was opened.",
    )
    if (!options.deploy) {
        if (json) {
            printJson({ status: "ALREADY_MERGED", url: null, alreadyMerged: true, adoption: compactAdoption(merged), deploy: null })
        } else {
            printLine(`Result:     ALREADY_MERGED (not deployed). Deploy with: spaceboy deploy --project ${projectId}`)
        }
        return
    }
    printDiagnostic(`[4/4] Deploy to ${target.toLowerCase()} (the merged commit, again)`)
    const requested = await requestDeployQueued({
        projectId,
        target,
        trigger: "CLI_DEPLOY",
        queue: true,
        queueTimeoutMinutes: Number(options.timeout),
    })
    const deployId = requested.userDidRequestEnvironmentDeploy.id
    if (!options.wait) {
        printDeployRequested({ json, deployId, projectId, target, adoption: merged, verbose: options.verbose === true, alreadyMerged: true })
        return
    }
    await followDeploy({
        json,
        deployId,
        projectId,
        target,
        timeoutMinutes: Number(options.timeout),
        adoption: merged,
        acknowledgedFromMemory: 0,
        verbose: options.verbose === true,
        alreadyMerged: true,
    })
}

/**
 * The merge is done but the deploy request did not get an answer: it may or
 * may not have started a deploy, so the error says the code is on main and
 * how to check before deploying (instead of a bare network error that reads
 * as "nothing happened"). Other errors pass through unchanged.
 */
/**
 * The deploy call got no answer after the merge: the server may have
 * requested the deploy itself on accepting it. Read the adoption: its deploy
 * is this push's deploy (followed as if the call had answered), and a gate's
 * refusal recorded there is reported as such. Otherwise (an older server, or
 * no answer again) the call's error, explained by mergedButDeployUnknown.
 */
export async function serverRequestedDeployOrThrow(error: unknown, projectId: string, accepted: GqlRepoAdoption): Promise<string> {
    if (!(error instanceof TransientApiError)) {
        throw error
    }
    const adoption = await graphqlRequest<RepoAdoptionData>(repoAdoptionQuery, { input: { adoptionId: accepted.id } }).then(
        (data) => data.repoAdoption,
        () => accepted,
    )
    const deployId = adoption.deployId ?? accepted.deployId
    if (deployId) {
        printDiagnostic(`      The deploy request got no answer (${error.message}); following the deploy the server started for this push: ${deployId}`)
        return deployId
    }
    if (adoption.deployRefusal) {
        throw new CliError(
            `Merged into main (${accepted.commitSha ?? accepted.id}), but the deploy was refused: ${adoption.deployRefusal}`,
            EXIT_FAILURE,
            "DEPLOY_REFUSED",
            { kind: "run_command", value: `spaceboy deploy --project ${projectId}` },
            { adoptionId: accepted.id, commitSha: accepted.commitSha ?? null },
        )
    }
    throw mergedButDeployUnknown(error, projectId, accepted)
}

export function mergedButDeployUnknown(error: unknown, projectId: string, accepted: GqlRepoAdoption): unknown {
    if (!(error instanceof TransientApiError)) {
        return error
    }
    const deploy = `spaceboy deploy --project ${projectId}`
    return new CliError(
        `Merged into main (${accepted.commitSha ?? accepted.id}), but the deploy request got no answer (${error.message}). ` +
            `Check whether a deploy started with: spaceboy deploys --project ${projectId}; if none did, run: ${deploy}`,
        EXIT_FAILURE,
        "DEPLOY_REQUEST_UNKNOWN",
        { kind: "run_command", value: `spaceboy deploys --project ${projectId}` },
        { adoptionId: accepted.id, commitSha: accepted.commitSha ?? null },
    )
}

/**
 * What a development push means for production, from the pushed folder's
 * repobot.deploy.json: the platform deploys production after a push only
 * when the project opted in ("autoDeployProduction": true).
 */
export function productionFollowsMainNotice(projectId: string, folder: string = process.cwd()): string {
    let autoDeploy = false
    try {
        const manifest = JSON.parse(readFileSync(resolve(folder, "repobot.deploy.json"), "utf8")) as { autoDeployProduction?: unknown }
        autoDeploy = manifest.autoDeployProduction === true
    } catch {
        autoDeploy = false
    }
    return autoDeploy
        ? "auto-deploy is on (repobot.deploy.json autoDeployProduction): a production deploy of this commit is created by the platform once its checks pass, shown as AUTO_PRODUCTION in `spaceboy deploys`."
        : `unchanged (production is deployed only when asked: spaceboy deploy --project ${projectId} --target production).`
}

/** A preflight report as `push` returns it: what needs attention listed, the rest counted. */
export interface CompactReport extends Omit<NonNullable<GqlRepoAdoption["report"]>, "findings"> {
    /** BLOCKING and WARNING findings only. */
    findings: NonNullable<GqlRepoAdoption["report"]>["findings"]
    /**
     * INFO findings that ask something of the user before going live (e.g.
     * connecting Stripe for a payments app), listed in full. Never gating.
     */
    notices: NonNullable<GqlRepoAdoption["report"]>["findings"]
    /** The other INFO findings, counted per rule (never gating). */
    infoFindingCounts: { rule: string; count: number }[]
    /** How many of those are about files unchanged from the project's starter. */
    unchangedStarterFindingCount: number
}

const UNCHANGED_FROM_STARTER = /Unchanged from the project's template/

/**
 * INFO rules worth a line of their own: each is at most one finding per
 * push and names something to do before production (the server's
 * AdoptionPreflight emits them).
 */
const NOTICE_RULES = new Set([
    "payments.stripe_needed_for_production",
    "auth.signin_credentials_needed",
    // The tree fits this project, but a project created today (a separate
    // production project, say) starts on a newer kernel contract and would
    // refuse it: said on every push, long before that door.
    "kernel.contract_behind_current",
    // A `kernel upgrade`d tree that moves the project's starter baseline
    // forward, or one that named the served kernel but could not (why).
    "kernel.starter_baseline_moved",
    "kernel.starter_baseline_not_moved",
    // A lost starter baseline the platform rebuilt (what it did, and which commit now counts).
    "kernel.starter_baseline_restored",
])

/**
 * Notices about the starter baseline that the person pushing should act on or
 * at least read: "none needing action" is never true while one is present.
 */
const STARTER_ATTENTION_RULES = new Set(["kernel.starter_baseline_not_moved", "kernel.starter_baseline_restored"])

/**
 * `push` output is read by agents: INFO findings (several hundred lines on
 * a fresh starter, most about starter files the customer never touched,
 * such as its test fixtures that look like secrets) are counted, not
 * listed, except the few NOTICE_RULES that name something to do before
 * going live. Warnings and blocking findings stay in full. The whole report is
 * still one command away: `spaceboy projects adoption show <id> --json`.
 */
export function compactAdoption(adoption: GqlRepoAdoption): Omit<GqlRepoAdoption, "report"> & { report: CompactReport | null } {
    const report = adoption.report
    if (report === null) {
        return { ...adoption, report: null }
    }
    const notices = report.findings.filter((finding) => finding.severity === "INFO" && NOTICE_RULES.has(finding.rule))
    const info = report.findings.filter((finding) => finding.severity === "INFO" && !NOTICE_RULES.has(finding.rule))
    const counts = new Map<string, number>()
    for (const finding of info) {
        counts.set(finding.rule, (counts.get(finding.rule) ?? 0) + 1)
    }
    return {
        ...adoption,
        report: {
            ...report,
            findings: report.findings.filter((finding) => finding.severity !== "INFO"),
            notices,
            infoFindingCounts: [...counts.entries()].map(([rule, count]) => ({ rule, count })),
            unchangedStarterFindingCount: info.filter((finding) => UNCHANGED_FROM_STARTER.test(finding.message)).length,
        },
    }
}

/** The notices, then one line for the other INFO findings of a push that went through (stderr). */
export function printInfoSummary(adoption: GqlRepoAdoption, verbose = false): void {
    const report = compactAdoption(adoption).report
    const notices = report?.notices ?? []
    const restored = notices.some((notice) => notice.rule === "kernel.starter_baseline_restored")
    const moved = restored ? null : starterMovedLine(adoption)
    if (moved !== null) {
        printDiagnostic(moved)
    }
    for (const notice of notices) {
        if (moved !== null && notice.rule === "kernel.starter_baseline_moved") {
            continue // Said above, in the past tense.
        }
        printDiagnostic(starterNoticeText(notice, adoption))
    }
    // The stored findings are capped: a notice the cap cut is still counted.
    const listed = new Set(notices.map((notice) => notice.rule))
    const cut = (report?.ruleCounts ?? []).filter(
        (entry) => STARTER_ATTENTION_RULES.has(entry.rule) && entry.count > 0 && !listed.has(entry.rule),
    )
    for (const entry of cut) {
        printDiagnostic(
            `Attention: the preflight recorded ${entry.rule}; read it with: spaceboy projects adoption show ${adoption.id}`,
        )
    }
    const attention = cut.length > 0 || notices.some((notice) => STARTER_ATTENTION_RULES.has(notice.rule))
    const total = report?.infoFindingCounts.reduce((sum, entry) => sum + entry.count, 0) ?? 0
    if (report === null || total === 0) {
        return
    }
    printDiagnostic(infoSummaryLine(report, adoption.id, attention, verbose))
    if (verbose) {
        for (const finding of (adoption.report?.findings ?? []).filter((entry) => entry.severity === "INFO")) {
            const where = finding.path ? `${finding.path}${finding.line ? `:${finding.line}` : ""}` : "-"
            printDiagnostic(`  ${finding.rule}  ${where}  ${finding.message}`)
        }
    }
}

/**
 * One line for the informational notes: how many, that none blocks, the
 * kinds (most frequent first) and how to list them. Warnings and refusals
 * are printed in full elsewhere; INFO notes never stop a push.
 */
export function infoSummaryLine(report: CompactReport, adoptionId: string, attention: boolean, verbose: boolean): string {
    const total = report.infoFindingCounts.reduce((sum, entry) => sum + entry.count, 0)
    const kinds = [...report.infoFindingCounts].sort((a, b) => b.count - a.count)
    const shown = kinds.slice(0, 3).map((entry) => `${entry.count} ${entry.rule}`)
    const more = kinds.length > shown.length ? `, ${kinds.length - shown.length} more kind(s)` : ""
    const unchanged = report.unchangedStarterFindingCount
    return (
        `Preflight: ${total} informational note(s), none blocking` +
        (attention ? " (the notice above needs your attention)" : ", none needing action") +
        ` (${shown.join(", ")}${more}` +
        (unchanged > 0 ? `; ${unchanged} about starter files you have not changed` : "") +
        ")" +
        (verbose ? ":" : `. List them with --verbose, or: spaceboy projects adoption show ${adoptionId}`)
    )
}

/** One notice as printed: the starter-baseline ones stand out and always say what to do next. */
function starterNoticeText(notice: { rule: string; message: string }, adoption: GqlRepoAdoption): string {
    if (!STARTER_ATTENTION_RULES.has(notice.rule)) {
        return `Note: ${notice.message}`
    }
    const hasNext = /spaceboy kernel|[Rr]eport it|Reject this/.test(notice.message)
    return (
        `Attention: ${notice.message}` +
        (hasNext
            ? ""
            : notice.rule === "kernel.starter_baseline_restored"
              ? ` Nothing to do: later pushes are checked against the rebuilt starter. See: spaceboy kernel status --project ${adoption.projectId}`
              : ` Next: spaceboy kernel status --project ${adoption.projectId} shows where the starter baseline stands; run spaceboy kernel upgrade, then push again.`)
    )
}

/**
 * "Starter kernel moved rt-a → rt-b (contract v13)" / "Starter baseline
 * moved v11 → v13 (kernel rt-a → rt-b)" once an accepted push moved it,
 * then what happens next; null otherwise (and against older servers).
 */
export function starterMovedLine(
    adoption: Pick<
        GqlRepoAdoption,
        "status" | "starterContractVersion" | "starterPreviousContractVersion" | "starterTemplateRef" | "starterPreviousTemplateRef"
    >,
): string | null {
    if (adoption.status !== "ACCEPTED" || adoption.starterContractVersion == null) {
        return null
    }
    return (
        describeStarterMove({
            fromVersion: adoption.starterPreviousContractVersion,
            toVersion: adoption.starterContractVersion,
            fromStamp: adoption.starterPreviousTemplateRef,
            toStamp: adoption.starterTemplateRef,
        }) + ": later pushes are checked against the new starter, and production takes this tree with its next deploy."
    )
}

/** The push command line to run next, repeating the flags this run was given. */
export function pushCommand(
    options: {
        project?: string
        source: string
        target: string
        deploy: boolean
        allowDirty?: boolean
        yes?: boolean
        timeout?: string
        wait?: boolean
        verbose?: boolean
        checkTimeout?: string
    },
    extra: string,
): string {
    const parts = ["spaceboy push"]
    if (options.project !== undefined) {
        parts.push(`--project ${options.project}`)
    }
    if (options.source !== ".") {
        parts.push(`--source ${shellQuote(options.source)}`)
    }
    if (options.timeout !== undefined && options.timeout !== "30") {
        parts.push(`--timeout ${options.timeout}`)
    }
    if (options.wait === false) {
        parts.push("--no-wait")
    }
    if (options.verbose === true) {
        parts.push("--verbose")
    }
    if (options.checkTimeout !== undefined && options.checkTimeout !== String(DEFAULT_CHECK_TIMEOUT_SECONDS) && extra !== "--no-check") {
        parts.push(`--check-timeout ${options.checkTimeout}`)
    }
    if (options.target !== "development") {
        parts.push(`--target ${options.target}`)
    }
    if (!options.deploy) {
        parts.push("--no-deploy")
    }
    if ((options.allowDirty === true || options.yes === true) && extra !== "--allow-dirty") {
        parts.push("--allow-dirty")
    }
    parts.push(extra)
    return parts.join(" ")
}

/** A path as one shell word (quoted only when it needs it). */
function shellQuote(value: string): string {
    return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** Secret findings listed by location in the warning summary, at most. */
export const SECRET_LOCATION_LIMIT = 20

/**
 * One line per warning kind with its count, printed right above the final
 * error, then where each secret-scan finding sits (`path:line  rule
 * <redacted excerpt>`, capped), so an agent can check the flagged values
 * instead of acknowledging a bare count.
 */
export function warningSummary(report: NonNullable<GqlRepoAdoption["report"]>, adoptionId?: string): string {
    const counts = new Map<string, number>()
    for (const finding of report.findings) {
        if (finding.severity === "WARNING") {
            counts.set(finding.rule, (counts.get(finding.rule) ?? 0) + 1)
        }
    }
    // Prefer the server's totals (findings can be truncated).
    for (const entry of report.ruleCounts) {
        if (counts.has(entry.rule)) {
            counts.set(entry.rule, entry.count)
        }
    }
    const lines = [...counts.entries()].map(([rule, count]) => `  ${count} x ${rule}`)
    const secrets = report.findings.filter(
        (finding) => (finding.severity === "WARNING" || finding.severity === "BLOCKING") && finding.rule.startsWith("secret."),
    )
    if (secrets.length > 0) {
        lines.push("", "Possible secrets (value redacted):")
        for (const finding of secrets.slice(0, SECRET_LOCATION_LIMIT)) {
            const where = `${finding.path ?? "-"}${finding.line ? `:${finding.line}` : ""}`
            lines.push(`  ${where}  ${finding.rule}  ${redactedExcerpt(finding.message)}`)
        }
        // ruleCounts mixes severities, so the unlisted count comes from the
        // findings; a capped findings list means there may be more.
        const more = secrets.length - Math.min(secrets.length, SECRET_LOCATION_LIMIT)
        if (more > 0 || report.findingsTruncated) {
            const show = adoptionId ? `spaceboy projects adoption show ${adoptionId}` : "spaceboy projects adoption show <id>"
            lines.push(`  and ${more}${report.findingsTruncated ? "+" : ""} more; full report: ${show}`)
        }
    }
    // Trusted kernel files (workflow and action files, .gitleaks.toml,
    // contract capabilities): which file and what kind of change, so the acknowledgement is of
    // something named. Asked once: a change already on main is not listed.
    const trusted = report.findings.filter(
        (finding) => finding.severity === "WARNING" && finding.rule === "kernel.trusted_file_changed",
    )
    if (trusted.length > 0) {
        lines.push("", "Trusted kernel files changed (acknowledged once; later pushes keeping them are not asked again):")
        for (const finding of trusted) {
            const kind = /^[^:]+: ([^.]+)\./.exec(finding.message)?.[1] ?? "changed"
            lines.push(`  ${finding.path ?? "-"}  ${kind}`)
        }
    }
    return ["Warnings to acknowledge:", ...lines].join("\n")
}

/** The server's redacted excerpt (`(value abcd…yz (40 chars), redacted)`) from a finding message. */
function redactedExcerpt(message: string): string {
    const match = /\(value (.*?\(\d+ chars\)), redacted\)/.exec(message)
    return match?.[1] ?? "(value not shown)"
}

const pendingAdoptionStatuses = new Set([
    "AWAITING_UPLOAD",
    "VALIDATING",
    "BLOCKED",
    "AWAITING_CONFIRMATION",
    "WRITING",
    "AWAITING_REVIEW",
])

/**
 * A project holds one adoption in flight at a time. When an earlier one is
 * still pending (an interrupted push, or an `adopt` never confirmed), say
 * which and give the exact command that clears it, before uploading anything.
 */
async function refuseOnPendingAdoption(projectId: string): Promise<GqlRepoAdoption[]> {
    const data = await graphqlRequest<RepoAdoptionsData>(repoAdoptionsQuery, { input: { projectId } })
    const pending = data.repoAdoptions.find((entry) => pendingAdoptionStatuses.has(entry.status))
    if (!pending) {
        return data.repoAdoptions
    }
    const what = `Adoption ${pending.id} (${pending.sourceLabel ?? "unlabelled source"}, ${pending.status}, started ${pending.createdTime}) is still pending for this project`
    // An adoption this same user started that has written nothing (the server
    // lets exactly these states be cancelled) is a leftover of a failed or
    // interrupted push: replace it instead of making the caller clean up.
    if (cancellableAdoptionStatuses.has(pending.status) && (await startedByCaller(pending))) {
        try {
            await cancelAdoption(pending.id)
            printDiagnostic(`Superseded your earlier ${pending.status} adoption ${pending.id}: it had merged nothing, and is now cancelled.`)
            return data.repoAdoptions
        } catch (error) {
            if (!(error instanceof CliError)) {
                throw error
            }
            printDiagnostic(`Could not cancel the earlier adoption ${pending.id} (${error.message}).`)
        }
    }
    let next: string | undefined
    if (pending.status === "AWAITING_REVIEW") {
        next = `spaceboy projects adoption reject ${pending.id}`
    } else if (cancellableAdoptionStatuses.has(pending.status)) {
        next = `spaceboy projects adoption cancel ${pending.id}`
    }
    throw new CliError(
        next
            ? `${what}. Cancel it, then push again: ${next}`
            : `${what}; it is being processed. Check it with: spaceboy projects adoption show ${pending.id}`,
        EXIT_FAILURE,
        undefined,
        next ? { kind: "run_command", value: next } : undefined,
        pending,
    )
}

/** True only when the server says the adoption was started by the user these credentials belong to. */
async function startedByCaller(adoption: GqlRepoAdoption): Promise<boolean> {
    if (!adoption.requestedByUserId) {
        return false
    }
    try {
        const me = await graphqlRequest<CurrentUserData>(currentUserQuery)
        return me.currentUser.id === adoption.requestedByUserId
    } catch {
        return false
    }
}

/**
 * The checks-on-main line (stderr; --json carries `checks`). Said only when
 * a CI run on main has a verdict: Spaceboy runs no hosted checks on
 * per-project billing, so most repositories have none and nothing waits
 * for one.
 */
function printChecksLine(checks: MainChecks | null, projectId: string): void {
    if (checks === null || (checks.status !== "FAILING" && checks.status !== "HEALTHY")) {
        return
    }
    const suffix = checks.status === "FAILING" ? ` Details: spaceboy cicd --project ${projectId}` : ""
    printDiagnostic(`${describeMainChecks(checks)}.${suffix}`)
}

export { uncommittedChanges }

/**
 * push sends the last commit only. Uncommitted work used to get a one-line
 * note that agents missed, twice deploying stale code (friction 100): now a
 * dirty folder stops the push (exit 1, nothing uploaded) with a block that
 * names the files, unless --allow-dirty (or --yes) says to go ahead anyway,
 * in which case the same block is printed as a warning.
 */
function refuseOrWarnOnUncommittedChanges(
    source: string,
    allowDirty: boolean,
    options: { project?: string; source: string; target: string; deploy: boolean },
): boolean {
    const status = spawnSync("git", ["-C", source, "status", "--porcelain"], { encoding: "utf8" })
    if (status.status !== 0) {
        throw new CliError(`${source} is not a git checkout. Run spaceboy init first, or pass --source.`, EXIT_USAGE)
    }
    const changed = uncommittedChanges(status.stdout)
    if (changed.length === 0) {
        return false
    }
    const shown = changed.slice(0, 10).map((line) => `    ${line}`)
    if (changed.length > shown.length) {
        shown.push(`    ... and ${changed.length - shown.length} more`)
    }
    const rule = "=".repeat(72)
    printDiagnostic(
        [
            rule,
            allowDirty
                ? `WARNING: ${changed.length} UNCOMMITTED CHANGE(S) ARE NOT IN THIS PUSH (--allow-dirty)`
                : `STOPPED: ${changed.length} UNCOMMITTED CHANGE(S) WOULD NOT BE PUSHED`,
            "push sends the last commit only; these files stay behind:",
            ...shown,
            allowDirty
                ? "The deploy will run the last commit, without them."
                : 'Commit them first (git add -A && git commit -m "..."), then push again.',
            rule,
        ].join("\n"),
    )
    if (!allowDirty) {
        throw new CliError(
            `${changed.length} uncommitted change(s) would not be pushed; nothing was uploaded. Commit them and push again, or push the last commit anyway with --allow-dirty.`,
            EXIT_FAILURE,
            "UNCOMMITTED_CHANGES",
            { kind: "run_command", value: 'git add -A && git commit -m "..."' },
            { uncommittedChanges: changed.length, files: changed.slice(0, 50), pushAnyway: pushCommand(options, "--allow-dirty") },
        )
    }
    return true
}
