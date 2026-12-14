import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { environmentNotice } from "../config.js"
import { CliError, EXIT_FAILURE } from "../errors.js"
import {
    CreateProjectSourceDownloadData,
    createProjectSourceDownloadMutation,
    RepoAdoptionParentsData,
    repoAdoptionParentsQuery,
    PrepareStarterUpgradeData,
    prepareStarterUpgradeMutation,
    ProjectKernelStatusData,
    EnsureKernelCurrentData,
    RequestKernelRefreshData,
    ensureKernelCurrentMutation,
    projectKernelStatusQuery,
    requestKernelRefreshMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printLine, printSuccess } from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { newIdempotencyKey } from "../resolve.js"
import {
    applyUpgrade,
    assertReadyForUpgrade,
    blockersError,
    downloadStarterSafely,
    scratchObjectEnv,
    commitStarterTree,
    conflictGuidance,
    keptOursLine,
    staleRefreshStamps,
    contractVersion,
    findStarterBase,
    git,
    planUpgrade,
    projectCheckCommands,
    starterCommitMessage,
    starterIdentityAt,
    starterIdentityOfDir,
    UpgradeFile,
    UpgradePlan,
    upgradeBranchName,
} from "../starterUpgrade.js"

export function registerKernelCommands(program: Command): void {
    const kernel = program
        .command("kernel")
        .description("The project's starter (the platform kernel): status, upgrade to the version the project requires, refresh")

    kernel
        .command("status [projectId]")
        .description(
            "The project's kernel: vendored vs current template ref, and its kernel contract vs the one a project created today requires",
        )
        .option("--source <path>", "A checkout whose kernel-contract.json to compare too", ".")
        .action(async (projectIdArg: string | undefined, options: { source: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const source = resolve(options.source)
            const projectId = requireProjectId(projectIdArg, source)
            const data = await graphqlRequest<ProjectKernelStatusData>(
                projectKernelStatusQuery,
                { input: { projectId } },
            )
            const status = data.projectKernelStatus
            const checkout = checkoutContractVersion(source)
            if (json) {
                printJson({ ...status, checkoutContractVersion: checkout })
                return
            }
            printLine(`vendored: ${status.vendoredKernelRef ?? "unknown (predates tracking)"}`)
            printLine(`current:  ${status.currentKernelRef ?? "unknown"}`)
            printLine(
                `up to date: ${status.upToDate === null ? "unknown" : status.upToDate ? "yes" : "no — run \`spaceboy kernel refresh\`"}`,
            )
            printLine(`contract: ${formatContractStanding(status, checkout)}`)
            const starter = formatStarterBaseline(status)
            if (starter !== null) {
                printLine(`starter:  ${starter}`)
            }
            if (status.contractWarning) {
                printDiagnostic(`Warning: ${status.contractWarning}`)
            }
        })

    kernel
        .command("refresh <projectId>")
        .description(
            "Server-side kernel refresh (not the contract upgrade; for that use `kernel upgrade`): when every changed file "
                + "is still pristine the platform lands it mechanically (branch, pull request, merge); otherwise it prepares "
                + "the mechanical branch and dispatches a tracked task to reconcile drifted files and retire "
                + "KERNEL-WORKAROUND overrides, through the normal CI gates",
        )
        .action(async (projectId: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            // A refresh with nothing to reconcile lands mechanically (branch,
            // pull request, merge; post-merge CI guards it) and needs no
            // workspace agent; only drift that takes judgment dispatches one.
            const converged = (
                await graphqlRequest<EnsureKernelCurrentData>(ensureKernelCurrentMutation, { input: { projectId } })
            ).ensureKernelCurrent
            if (converged.state !== "NEEDS_AGENT") {
                if (json) {
                    printJson({ landed: converged.state, ...converged })
                    return
                }
                printLine(
                    converged.state === "CURRENT"
                        ? "The kernel is already current; nothing to refresh."
                        : converged.state === "AUTO_MERGED"
                          ? `Refreshed to ${(converged.toKernelRef ?? "").slice(0, 12)} mechanically: ${String(converged.mergedFileCount)} files merged (no agent needed). It deploys like any merge to main.`
                          : `A refresh to ${(converged.toKernelRef ?? "").slice(0, 12)} is already in progress (its kernel-refresh branch exists); nothing new was started.`,
                )
                return
            }
            const data = await graphqlRequest<RequestKernelRefreshData>(
                requestKernelRefreshMutation,
                { input: { projectId, idempotencyKey: newIdempotencyKey() } },
            )
            const refresh = data.requestKernelRefresh
            if (json) {
                printJson(refresh)
                return
            }
            printLine(
                `Refresh ${refresh.fromKernelRef.slice(0, 12)} -> ${refresh.toKernelRef.slice(0, 12)} `
                    + `staged on ${refresh.branch}`,
            )
            printLine(
                `mechanical: ${refresh.replacedCount} replaced, ${refresh.addedCount} added; `
                    + `agent work: ${refresh.removedCount} to delete, ${refresh.conflictPaths.length} to reconcile`,
            )
            if (refresh.conflictPaths.length > 0) {
                printLine(`conflicts: ${refresh.conflictPaths.join(", ")}`)
            }
            printLine(
                `task ${refresh.task.id} (${refresh.task.status}) — follow with \`spaceboy tasks\``,
            )
        })

    kernel
        .command("upgrade")
        .description(
            "Bring this checkout onto the starter its project requires (what a push refused with " +
                "\"bring the tree to vN first\"): a three-way merge on a new branch, never on a dirty tree, never forced",
        )
        .option("--project <projectId>", "Project (default: the folder's `spaceboy init` link)")
        .option("--source <path>", "The project's git checkout", ".")
        .option(
            "--plan",
            "Change nothing; list every file the starter changed: applies on its own (unchanged here), merges cleanly, " +
                "conflicts, or already current; the contract bump; and project edits the kernel should turn into extension points",
        )
        .option("--dry-run", "Same as --plan")
        .option("--base <commit>", "The commit holding the unmodified starter you began from (default: found in history)")
        .option("--branch <name>", "Branch to create for the merge (default: spaceboy/starter-upgrade-<version>)")
        .option(
            "--allow-delete <path...>",
            "With an unverifiable --base only: let the merge delete exactly these paths (each must be a starter file you never kept)",
        )
        .action(
            async (options: { project?: string; source: string; plan?: boolean; dryRun?: boolean; base?: string; branch?: string; allowDelete?: string[] }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const preview = options.plan === true || options.dryRun === true
                const source = resolve(options.source)
                const projectId = requireProjectId(options.project, source)
                const notice = environmentNotice()
                if (notice !== undefined) {
                    printDiagnostic(notice)
                }
                assertReadyForUpgrade(source)
                const base = findStarterBase(source, options.base)

                const ref = await upgradeTargetRef(projectId)
                const scratch = mkdtempSync(join(tmpdir(), "spaceboy-starter-"))
                // A dry run writes git objects only to a scratch store.
                const objects = preview ? scratchObjectEnv(source) : undefined
                try {
                    const download = await graphqlRequest<CreateProjectSourceDownloadData>(createProjectSourceDownloadMutation, {
                        input: { projectId, ...(ref !== undefined ? { ref } : {}) },
                    })
                    printDiagnostic(`Downloading ${projectId}'s starter at ${download.createProjectSourceDownload.ref}...`)
                    await downloadStarterSafely(download.createProjectSourceDownload.url, scratch)
                    const to = starterIdentityOfDir(scratch)
                    const head = starterIdentityAt(source, "HEAD")
                    if (to.contractVersion !== null && head.contractVersion !== null && head.contractVersion > to.contractVersion) {
                        throw new CliError(
                            `This checkout is on kernel contract v${head.contractVersion}, newer than project ${projectId}'s starter (v${to.contractVersion}); ` +
                                "an upgrade cannot go backwards. Push to a project created from the newer starter.",
                            EXIT_FAILURE,
                        )
                    }
                    const env = objects?.env
                    const starter = commitStarterTree(
                        source,
                        scratch,
                        base.commit,
                        starterCommitMessage(projectId, to, download.createProjectSourceDownload.ref),
                        env,
                    )
                    const plan = planUpgrade(source, base, starter.commit, to, { allowDelete: options.allowDelete, env })
                    const stale = staleRefreshStamps(source, starter.commit, env)
                    if (stale.length > 0) {
                        printDiagnostic(
                            `Warning: this checkout's kernel refresh stamp is older than the upgrade target's (${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ", ..." : ""}). ` +
                                "Run `spaceboy kernel refresh` first so the upgrade starts from the current kernel; continuing.",
                        )
                    }
                    const baseTree = git(source, ["rev-parse", `${base.commit}^{tree}`], { env }).stdout.trim()
                    if (baseTree === starter.tree || (plan.projectChanges.length === 0 && plan.blockers.length === 0)) {
                        if (json) {
                            printJson({ status: "UP_TO_DATE", projectId, ...summarize(plan) })
                        } else {
                            printSuccess(`Already on ${projectId}'s starter (${identityLine(to)}); nothing to merge.`)
                        }
                        return
                    }
                    const branch = options.branch ?? upgradeBranchName(plan.to, plan.starterCommit)
                    if (preview) {
                        if (json) {
                            printJson({ status: plan.blockers.length > 0 ? "BLOCKED" : "DRY_RUN", projectId, branch, ...summarize(plan) })
                            return
                        }
                        printFilePlan(plan)
                        printLine("")
                        printPlan(plan)
                        printExtensionPoints(plan)
                        printLine("")
                        printLine(
                            plan.blockers.length > 0
                                ? "Plan only: nothing was changed. The upgrade would refuse (see above)."
                                : `Plan only: nothing was changed. Run \`spaceboy kernel upgrade\` to merge on a new branch ${branch}.`,
                        )
                        return
                    }
                    if (plan.blockers.length > 0) {
                        if (!json) {
                            printPlan(plan)
                        }
                        throw blockersError(plan.blockers)
                    }
                    finishUpgrade(source, plan, branch, projectId, json)
                } finally {
                    objects?.cleanup()
                    rmSync(scratch, { recursive: true, force: true })
                }
            },
        )
}

/** Guidance for a conflict the plan predicts: a seed file is kept as the app's, both-added files get the likely cause. */
function planGuidance(plan: UpgradePlan, path: string): string {
    const file = plan.files.find((entry) => entry.path === path)
    if (file?.owner === "seed") {
        return "seed file: the upgrade keeps your version automatically"
    }
    return conflictGuidance(path, file?.kernelChange === "added" && file.project === "edited")
}

function finishUpgrade(source: string, plan: UpgradePlan, branch: string, projectId: string, json: boolean): void {
    const result = applyUpgrade(source, plan, branch)
    const checks = projectCheckCommands(source)
    if (!json) {
        for (const path of result.keptOurs) {
            printLine(keptOursLine(path))
        }
    }
    if (result.conflicts.length > 0) {
        if (!json) {
            printPlan(plan)
            printLine("")
            printLine(`The merge stopped on ${result.conflicts.length} conflict(s), on branch ${branch}:`)
            for (const path of result.conflicts) {
                printLine(`  ${path}`)
                printLine(`      ${conflictGuidance(path, result.addAddConflicts.includes(path))}`)
            }
            printLine("")
            printExtensionPoints(plan)
            printLine("")
            printLine("Then: git add <files> && git commit --no-edit")
            printLine(`Then run the project's checks: ${checks.join(" && ") || "(none found in package.json)"}`)
            printLine(`To give up instead: git merge --abort && git switch ${result.previousBranch ?? "-"} && git branch -D ${branch}`)
        }
        throw new CliError(
            `The starter merge has ${result.conflicts.length} conflict(s) to resolve on branch ${branch} (listed above); nothing was committed.`,
            EXIT_FAILURE,
            undefined,
            undefined,
            {
                ...summarize(plan),
                status: "CONFLICTS",
                keptOurs: result.keptOurs,
                projectId,
                branch,
                conflicts: result.conflicts.map((path) => ({ path, guidance: conflictGuidance(path, result.addAddConflicts.includes(path)) })),
                checks,
            },
        )
    }
    if (json) {
        printJson({ status: "MERGED", projectId, branch, commit: result.commit, keptOurs: result.keptOurs, checks, ...summarize(plan) })
        return
    }
    printPlan(plan)
    printExtensionPoints(plan)
    printLine("")
    printSuccess(`Merged the starter on branch ${branch} (commit ${result.commit?.slice(0, 12)}).`)
    printLine("Next:")
    printLine(`  git show --stat HEAD^2..HEAD      # review what the starter changed in your project`)
    for (const command of checks) {
        printLine(`  ${command}`)
    }
    printLine(`  git switch ${result.previousBranch ?? "<your branch>"} && git merge --no-ff ${branch}   # when satisfied; a merge commit, not squash`)
    printLine("  spaceboy push")
}

/**
 * The starter to merge: the kernel the platform serves for the project
 * now, which the server prepares in the project's repository
 * (prepareStarterUpgrade). Pushing the merged tree then moves the
 * project's starter baseline forward. Against an older server, which
 * cannot move a baseline, it is the project's own starter (below).
 */
async function upgradeTargetRef(projectId: string): Promise<string | undefined> {
    try {
        const data = await graphqlRequest<PrepareStarterUpgradeData>(prepareStarterUpgradeMutation, { input: { projectId } })
        return data.prepareStarterUpgrade.ref
    } catch (error) {
        if (error instanceof Error && /prepareStarterUpgrade|PrepareStarterUpgradeInput/.test(error.message)) {
            return starterRef(projectId)
        }
        throw error
    }
}

/**
 * Older servers: the hosted-repository ref holding the starter the
 * project's preflight compares against: the parent of the first ACCEPTED
 * adoption, or (before any) the default branch, returned as undefined.
 */
async function starterRef(projectId: string): Promise<string | undefined> {
    const data = await graphqlRequest<RepoAdoptionParentsData>(repoAdoptionParentsQuery, { input: { projectId, limit: 100 } })
    const accepted = data.repoAdoptions
        .filter((entry) => entry.status === "ACCEPTED" && entry.parentSha)
        .sort((a, b) => a.createdTime.localeCompare(b.createdTime))
    return accepted[0]?.parentSha ?? undefined
}

function identityLine(identity: { contractVersion: number | null; stamp: string | null }): string {
    return `contract v${identity.contractVersion ?? "?"}, stamp ${identity.stamp ?? "none"}`
}

function summarize(plan: UpgradePlan) {
    return {
        base: { commit: plan.base.commit, source: plan.base.source },
        from: plan.from,
        to: plan.to,
        head: plan.head,
        starterCommit: plan.starterCommit,
        starterChanges: plan.starterChanges,
        projectChanges: plan.projectChanges,
        conflicts: plan.conflicts,
        blockers: plan.blockers,
        notes: plan.notes,
        contract: { from: plan.from.contractVersion, to: plan.to.contractVersion, checkout: plan.head.contractVersion },
        files: plan.files,
        extensionPointCandidates: plan.extensionPointCandidates.map((file) => file.path),
    }
}

const RESULT_LABELS: Record<UpgradeFile["result"], string> = {
    applies: "Applies on its own (unchanged in this project)",
    merges: "Merges cleanly (edited here and by the kernel; git combines both)",
    conflict: "Conflicts (edited here and by the kernel; you resolve them)",
    current: "Already current (this project has the starter's version)",
}

function fileLine(file: UpgradeFile): string {
    const edited = file.project === "unchanged" ? "" : `, ${file.project} here`
    return `  ${file.path}  [${file.owner}, ${file.kernelChange}${edited}]`
}

/** The per-file plan: the contract bump, then each starter change grouped by what the upgrade does with it. */
export function printFilePlan(plan: UpgradePlan): void {
    const count = (result: UpgradeFile["result"]): number => plan.files.filter((file) => file.result === result).length
    const kind = (change: UpgradeFile["kernelChange"]): number => plan.files.filter((file) => file.kernelChange === change).length
    const from = plan.head.contractVersion ?? plan.from.contractVersion
    printLine(
        `Kernel upgrade plan: contract v${from ?? "?"} -> v${plan.to.contractVersion ?? "?"}` +
            (from !== null && from === plan.to.contractVersion ? " (no contract bump; starter files only)" : ""),
    )
    printLine(
        `${plan.files.length} starter file(s) change (${kind("added")} added, ${kind("modified")} modified, ${kind("removed")} removed): ` +
            `${count("applies")} apply on their own, ${count("merges")} merge cleanly, ${count("conflict")} conflict, ${count("current")} already current.`,
    )
    for (const result of ["conflict", "merges", "applies", "current"] as const) {
        const files = plan.files.filter((file) => file.result === result)
        if (files.length === 0) {
            continue
        }
        printLine("")
        printLine(`${RESULT_LABELS[result]} (${files.length}):`)
        for (const file of files) {
            printLine(result === "conflict" ? `${fileLine(file)}  -> ${planGuidance(plan, file.path)}` : fileLine(file))
        }
    }
}

/**
 * Starter files this project edited that the kernel changed again. Each
 * one costs a merge on every upgrade; the list is feedback for the kernel
 * (a hook, config or seed file there would remove the merge).
 */
export function printExtensionPoints(plan: UpgradePlan): void {
    if (plan.extensionPointCandidates.length === 0) {
        return
    }
    printLine("")
    printLine(
        `Extension-point feedback for the kernel (${plan.extensionPointCandidates.length}): starter files this project edits and the kernel ` +
            "keeps changing; each costs a merge on every upgrade. Send the list to the kernel maintainers (no action needed here):",
    )
    for (const file of plan.extensionPointCandidates) {
        printLine(`  ${file.path}  [${file.owner}, ${file.result === "conflict" ? "conflicts" : "merges"} this time]`)
    }
}

/** The kernel-contract version of a checkout's kernel-contract.json; null when absent. */
function checkoutContractVersion(source: string): number | null {
    const path = join(source, "kernel-contract.json")
    return existsSync(path) ? contractVersion(readFileSync(path, "utf8")) : null
}

/**
 * The starter baseline line: its contract and, when it moved, the latest
 * move. Same contract: "v13, kernel rt-b (from rt-a on 2026-12-02)", the
 * stamps being what moved; another contract: "v13, moved from v11 on
 * 2026-12-02 (kernel rt-a → rt-b)". Stamps the server did not send are left
 * out. Null against an older server.
 */
export function formatStarterBaseline(status: {
    starterContractVersion?: number | null
    starterMoves?:
        | {
              fromContractVersion: number | null
              toContractVersion: number | null
              fromTemplateRef?: string | null
              toTemplateRef?: string | null
              movedTime: string
          }[]
        | null
}): string | null {
    if (status.starterContractVersion === undefined && status.starterMoves === undefined) {
        return null
    }
    const version = `v${status.starterContractVersion ?? "?"}`
    const moves = status.starterMoves ?? []
    const last = moves[moves.length - 1]
    if (last === undefined) {
        return `${version} (the starter the project was created from)`
    }
    const date = last.movedTime.slice(0, 10)
    const count = moves.length > 1 ? ` (${moves.length} moves)` : ""
    if (last.fromContractVersion != null && last.fromContractVersion === last.toContractVersion) {
        const kernel = last.toTemplateRef ? `, kernel ${last.toTemplateRef}` : ""
        const from = last.fromTemplateRef ? `from ${last.fromTemplateRef} ` : ""
        return `${version}${kernel} (${from}on ${date})${count}`
    }
    const stamps = last.toTemplateRef ? ` (kernel ${last.fromTemplateRef ? `${last.fromTemplateRef} → ` : ""}${last.toTemplateRef})` : ""
    return `${version}, moved from v${last.fromContractVersion ?? "?"} on ${date}${stamps}${count}`
}

/** One line: the repository's contract, this checkout's, and what a project created today requires. */
export function formatContractStanding(
    status: { projectContractVersion?: number | null; currentContractVersion?: number | null },
    checkout: number | null,
): string {
    const project = status.projectContractVersion ?? null
    const current = status.currentContractVersion ?? null
    const parts = [`project v${project ?? "?"}`]
    if (checkout !== null && checkout !== project) {
        parts.push(`this checkout v${checkout}`)
    }
    parts.push(`a new project requires v${current ?? "?"}`)
    const behind = project !== null && current !== null && project < current
    return `${parts.join(", ")}${behind ? " (behind)" : project !== null && project === current ? " (current)" : ""}`
}

function printPlan(plan: UpgradePlan): void {
    const count = (status: string): number => plan.starterChanges.filter((change) => change.status === status).length
    printLine(`Base:      ${plan.base.description}`)
    printLine(`Starter:   ${identityLine(plan.from)}  ->  ${identityLine(plan.to)}`)
    printLine(`This tree: ${identityLine(plan.head)}`)
    printLine(
        `The starter changed ${plan.starterChanges.length} file(s): ${count("A")} added, ${count("M") + count("T")} modified, ${count("D")} deleted. ` +
            `The merge changes ${plan.projectChanges.length} file(s) in this checkout.`,
    )
    for (const note of plan.notes) {
        printLine(`Note: ${note}`)
    }
    if (plan.blockers.length > 0) {
        printLine(`Refused (${plan.blockers.length}): paths the upgrade must not touch:`)
        for (const blocker of plan.blockers) {
            printLine(`  ${blocker.path}: ${blocker.reason}`)
        }
    }
    if (plan.conflicts.length > 0) {
        printLine(`Conflicts (${plan.conflicts.length}): files both you and the starter changed:`)
        for (const path of plan.conflicts) {
            printLine(`  ${path}  -> ${planGuidance(plan, path)}`)
        }
    } else {
        printLine("No conflicts: the merge applies cleanly.")
    }
}
