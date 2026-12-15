import { markPublished, playLaunch, takeFirstPublish, tookText } from "../artHooks.js"
import { Command } from "commander"
import { UsageBillingRefusal, apiRequestTimeouts, graphqlRequest, isUnknownInputFieldError, usageBillingRefusalOf } from "../client.js"
import { parseConfirmCharge, paymentRequiredFields, readPaymentStatus, receiptEvent, receiptLine, waitForProjectCovered } from "./billing.js"
import type { ProjectPaymentStatus } from "../operations.js"
import { dashboardUrl } from "../config.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE, EXIT_WAIT_ENDED, TransientApiError } from "../errors.js"
import type { DeployInProgressRefusal } from "../client.js"
import {
    CancelDeployData,
    EnvironmentDeployByIdData,
    EnvironmentDeployNoticesData,
    EnvironmentDeploysData,
    EnvironmentInfrastructureData,
    environmentInfrastructureQuery,
    GqlDeploy,
    GqlDeployNotice,
    GqlPromotion,
    RepoPromotionByIdData,
    RepoPromotionEventsData,
    RepoPromotionsData,
    RequestDeployData,
    RequestPromotionData,
    RequestTeardownData,
    cancelDeployMutation,
    DeployLogData,
    deployLogQuery,
    environmentDeployByIdQuery,
    environmentDeployNoticesQuery,
    environmentDeploysQuery,
    repoPromotionByIdQuery,
    repoPromotionEventsQuery,
    repoPromotionsQuery,
    requestDeployMutation,
    requestPromotionMutation,
    requestTeardownMutation,
    UsageBillingData,
    usageBillingQuery,
} from "../operations.js"
import {
    formatInstant,
    printDiagnostic,
    printJson,
    printJsonLine,
    printLine,
    printSuccess,
    printTable,
} from "../output.js"
import { describeMainChecks, readMainChecks } from "../mainChecks.js"
import { projectOptionDescription, readProjectLink, requireProjectId } from "../projectLink.js"
import { findUnshippedLocalWork } from "../unshipped.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

const terminalStatuses = new Set(["SUCCEEDED", "FAILED", "CANCELED"])
const activeStatuses = new Set(["QUEUED", "PROVISIONING_INFRA", "RUNNING"])
const terminalPromotionStatuses = new Set(["SUCCEEDED", "FAILED", "REJECTED"])
/**
 * How often a wait polls and how far it backs off while the API cannot
 * answer. One status read is bounded by apiRequestTimeouts.statusMs.
 * Exported so tests can make it instant.
 */
export const deployPolling = { intervalMs: 5_000, maxBackoffMs: 30_000 }
const defaultTimeoutMinutes = 30
const defaultPaymentTimeoutMinutes = 30

// Single source of truth for the CLI's teardown warning. Billing facts: no
// per-environment fee is charged; taking production down ends a published
// project's monthly charge on per-project billing (prorated credit), and an
// existing plan's purchase is not changed by a teardown.
const undeployWarningLines = [
    "This permanently deletes the deployed environment:",
    "  - The live app URL goes offline immediately.",
    "  - If the environment has a database, it and all its data are permanently",
    "    deleted. This cannot be undone.",
    "  - Auth users are permanently deleted.",
    "  - Taking production down stops the project's monthly charge (the unused part",
    "    of the month is credited). On an existing plan, its purchase is unchanged.",
    "  - Deploying again later recreates the environment from scratch (empty database).",
]

export function registerDeployCommands(program: Command): void {
    program
        .command("deploy")
        .description(
            "Redeploy what is already hosted (the project's main); new local commits are shipped by `spaceboy push`, not by deploy. " +
                "Development by default, and development is free for every app (within the free development limits: one environment per organization, a 1 GB database; refusals name the limit). " +
                "Publishing to production is priced per published project, shared by all its environments; see `spaceboy billing show`",
        )
        .option("--project <projectId>", "Project to deploy (default: the folder's `spaceboy init` link)")
        .option("--target <target>", "development or production", "development")
        .option("--no-wait", "Return immediately after queueing the deploy")
        .option(
            "--timeout <minutes>",
            "How long --wait polls before failing",
            String(defaultTimeoutMinutes),
        )
        .option(
            "--confirm-charge <usd>",
            "production: confirm the monthly amount publishing a new project adds to the organization's card on file (must equal the stated price; without it the price is stated, nothing is charged, exit 4); then a person approves the charge at the one link this prints, and the command waits and carries on",
        )
        .option(
            "--wait-for-payment",
            "production (the default): when the project is not paid for and the organization has no card yet, print the one card link (project, organization, price, renewal), wait with a heartbeat until the payment provider confirms it, then continue the deploy by itself",
        )
        .option(
            "--no-wait-for-payment",
            "production: print the card link and exit 4 instead of waiting (for CI); re-attach later with `spaceboy billing wait --project <id>`",
        )
        .option(
            "--payment-timeout <minutes>",
            "How long the payment wait lasts before exit 6 (nothing charged or deployed; the link stays valid until the time printed)",
            String(defaultPaymentTimeoutMinutes),
        )
        .action(
            async (rawOptions: {
                project?: string
                target: string
                wait: boolean
                timeout: string
                confirmCharge?: string
                waitForPayment?: boolean
                paymentTimeout: string
            }) => {
                const options = { ...rawOptions, project: requireProjectId(rawOptions.project) }
                const json = program.opts<{ json?: boolean }>().json === true
                const target = options.target.toUpperCase()
                if (target !== "DEVELOPMENT" && target !== "PRODUCTION") {
                    throw new CliError(
                        `Unknown deploy target "${options.target}". Use development or production.`,
                        EXIT_USAGE,
                    )
                }
                const confirmChargeUsd = parseConfirmCharge(options.confirmCharge)
                const paymentTimeoutMinutes = Number(options.paymentTimeout)
                if (!Number.isFinite(paymentTimeoutMinutes) || paymentTimeoutMinutes <= 0) {
                    throw new CliError(
                        `--payment-timeout takes a positive number of minutes, not "${options.paymentTimeout}".`,
                        EXIT_USAGE,
                    )
                }
                // deploy ships what is hosted; say so when this folder holds
                // work the hosted copy lacks (advisory, never blocking).
                const unshipped =
                    readProjectLink(process.cwd()) === options.project
                        ? await findUnshippedLocalWork(process.cwd(), options.project)
                        : null
                if (unshipped !== null) {
                    printDiagnostic(unshipped.message)
                }
                if (target === "PRODUCTION") {
                    // Production refuses red checks on main (CI_RED); say so
                    // before anything is attempted, so nobody waits to learn it.
                    const checks = await readMainChecks(options.project)
                    if (checks?.status === "FAILING") {
                        printDiagnostic(
                            `${describeMainChecks(checks)}. Production deploys need green checks on main; ` +
                                `see spaceboy cicd --project ${options.project} for the failing jobs, and docs/project-checks.md in the project repository.`,
                        )
                    }
                    // Production ships through the reviewed-release pipeline
                    // (pull request -> review -> fix cycle -> merge -> deploy)
                    // when the work lives on an environment branch. Falls
                    // through to a direct deploy when there is nothing new to
                    // ship.
                    const handled = await tryPromoteToProduction({
                        projectId: options.project,
                        wait: options.wait,
                        timeoutMinutes: Number(options.timeout),
                        json,
                    })
                    if (handled) {
                        return
                    }
                    printDiagnostic("No environment branch changes to review; deploying production directly.")
                }
                const requestDeploy = async (): Promise<RequestDeployData> =>
                    requestDeployQueued({
                        projectId: options.project,
                        target,
                        trigger: "CLI_DEPLOY",
                        ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}),
                        queue: options.wait,
                        queueTimeoutMinutes: Number(options.timeout),
                    })
                let data: RequestDeployData
                // NDJSON once the payment wait starts (one event per line),
                // like `billing buy --wait`; one JSON value otherwise.
                let streaming = false
                try {
                    data = await requestDeploy()
                } catch (error) {
                    const refusal = usageBillingRefusalOf(error)
                    // Waits by default: one command from "not paid" to live.
                    if (options.waitForPayment === false || refusal?.code !== "PAYMENT_REQUIRED") {
                        throw error
                    }
                    streaming = true
                    announcePaymentRequired(refusal, json, await readPaymentStatus(options.project))
                    await waitForProjectCovered(options.project, paymentTimeoutMinutes, json)
                    data = await requestDeploy()
                }
                let deploy = data.userDidRequestEnvironmentDeploy
                if (options.wait) {
                    deploy = await waitForDeploy(deploy.id, Number(options.timeout))
                }
                const endpoints =
                    deploy.status === "SUCCEEDED" ? await deployEndpoints(deploy) : undefined
                // This command paid (it waited for the card link, or charged
                // the saved card with --confirm-charge; either billing model):
                // it ends with the receipt line and the live URL.
                const paidStatus = target === "PRODUCTION" && (streaming || confirmChargeUsd !== undefined) ? await readPaymentStatus(options.project) : undefined
                const receipt = paidStatus?.state === "PAID" ? paidStatus : undefined
                // A published project nearing or over its included room says
                // so here too, with the command and price that add more.
                const { room, scaling } = target === "PRODUCTION" ? await projectRoomNotice(options.project) : {}
                // Last read, best-effort (bounded to a few seconds): an older API simply has none.
                const notices = terminalStatuses.has(deploy.status) ? await deployNotices(deploy.id) : []
                const output = {
                    ...deploy,
                    ...(endpoints ? { endpoints } : {}),
                    ...(receipt ? { receipt: receiptEvent(receipt) } : {}),
                    ...(room ? { room } : {}),
                    ...(scaling ? { scaling } : {}),
                    ...(unshipped ? { unshippedLocalWork: unshipped } : {}),
                    ...(notices.length > 0 ? { notices } : {}),
                }
                if (json && streaming) {
                    printJsonLine({ event: "deployed", deploy: output })
                } else if (json) {
                    printJson(output)
                } else {
                    printDeploys([deploy])
                    if (endpoints) {
                        printEndpoints(endpoints)
                    }
                }
                if (!json) {
                    printDeployNotices(notices)
                    printDeployOutcome(deploy)
                }
                if (scaling && !json && deploy.status === "SUCCEEDED") {
                    printDiagnostic(scaling.note)
                }
                if (room && !json) {
                    printDiagnostic(room.message)
                }
                // A payment made by this command ends it with the receipt
                // line, then the live URL (every path: the card link, a
                // confirmed saved-card charge, either billing model).
                // On stdout, so a script or agent reading the output gets them.
                if (!json && receipt) {
                    printLine(receiptLine(receipt))
                }
                // A project's first successful production publish plays the
                // launch for a person at a terminal (art.ts, motion.ts); its
                // final frame carries the live URL, so `Live:` is not repeated.
                // Any other output (a pipe, --json, CI, an agent) is unchanged.
                const firstPublish = target === "PRODUCTION" && deploy.status === "SUCCEEDED" && takeFirstPublish(options.project)
                const launched =
                    firstPublish && !json && endpoints?.appUrl
                        ? await playLaunch({
                              commit: deploy.commitSha?.slice(0, 7),
                              took: tookText(deploy.createdTime, deploy.finishedAt),
                              url: endpoints.appUrl,
                          })
                        : false
                if (!json && !launched && (receipt || streaming) && endpoints?.appUrl) {
                    printLine(`Live: ${endpoints.appUrl}`)
                }
                if (deploy.status === "FAILED") {
                    const reason = describeDeployFailure(deploy)
                    const hint = connectionsHint(reason, options.project)
                    throw new CliError(reason + (hint === undefined ? "" : `\n${hint}, then deploy again.`), EXIT_FAILURE)
                }
            },
        )

    program
        .command("deploy-cancel")
        .description("Cancel an in-flight deploy (the environment keeps its last version)")
        .option("--deploy <deployId>", "Deploy to cancel")
        .option("--project <projectId>", "Cancel the active deploy of this project (default: the folder's `spaceboy init` link)")
        .option("--target <target>", "development or production (with --project)", "development")
        .action(
            async (options: { deploy?: string; project?: string; target: string }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const deployId =
                    options.deploy ??
                    (await findActiveDeployId(options.project, options.target))
                const data = await graphqlRequest<CancelDeployData>(cancelDeployMutation, {
                    input: { deployId },
                })
                const deploy = data.userDidCancelEnvironmentDeploy
                if (json) {
                    printJson(deploy)
                } else {
                    printDeploys([deploy])
                }
                if (deploy.status === "CANCELED") {
                    printSuccess("Deploy canceled. The environment keeps its last successful version.")
                } else {
                    printDiagnostic(
                        `Deploy already finished with status ${deploy.status}; nothing to cancel.`,
                    )
                }
            },
        )

    program
        .command("undeploy")
        .description(
            "Permanently delete a deployed environment and its data (irreversible)",
        )
        .option("--project <projectId>", projectOptionDescription)
        // No default: with the project now resolvable from the folder, the
        // environment to destroy must always be named explicitly.
        .requiredOption("--target <target>", "development or production")
        .option(
            "--force",
            "Skip the typed confirmation (required in non-interactive shells)",
        )
        .action(async (options: { project?: string; target: string; force?: boolean }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const target = parseTarget(options.target)
            const deploy = await findLatestDeployForTarget(requireProjectId(options.project), target)
            if (!deploy) {
                throw new CliError(
                    `Nothing is deployed to ${target.toLowerCase()} for this project.`,
                    EXIT_FAILURE,
                )
            }

            for (const line of undeployWarningLines) {
                printDiagnostic(line)
            }
            if (!options.force) {
                const answer = await promptForConfirmation(
                    `Type the environment name (${deploy.environmentName}) to confirm: `,
                )
                if (answer.trim() !== deploy.environmentName) {
                    throw new CliError("Confirmation did not match; nothing was deleted.", EXIT_USAGE)
                }
            }

            const data = await graphqlRequest<RequestTeardownData>(requestTeardownMutation, {
                input: {
                    environmentId: deploy.environmentId,
                    idempotencyKey: newIdempotencyKey(),
                },
            })
            const infrastructure = data.userDidRequestEnvironmentTeardown
            if (json) {
                printJson(infrastructure)
            } else {
                printLine(`${infrastructure.deploySlug}: ${infrastructure.status}`)
            }
            printSuccess(
                "Teardown started. Usage metering for this environment has stopped; resources are being deleted.",
            )
        })

    program
        .command("deploys")
        .description(
            "List recent deploys for a project: who or what started each (TRIGGER), its commit, and for a failed one where and why it stopped",
        )
        .option("--project <projectId>", projectOptionDescription)
        .option("--limit <count>", "Max deploys to return", "10")
        .option("--deploy <deployId>", "Show one deploy in full")
        .option("--log", "With --deploy: print the deploy job's log (kept for failed deploys)")
        .option("--raw", "With --log: print the log's bytes untouched, escape sequences included (the default on a terminal removes them)")
        .option(
            "--wait",
            "With --deploy: wait until the deploy finishes (riding out API errors), then exit 0 only if it SUCCEEDED; resumes a wait whose `push` or `deploy` process stopped",
        )
        .option("--timeout <minutes>", "With --wait: how long to wait", String(defaultTimeoutMinutes))
        .argument("[action]", "list (the default), show <deployId>, or wait <deployId> (same as --deploy <deployId> --wait)")
        .argument("[deployId]", "With show or wait: the deploy")
        .addHelpText(
            "after",
            "\nExamples:\n  spaceboy deploys                     # recent deploys (also: spaceboy deploys list)\n  spaceboy deploys wait edp_...        # wait for one; exit 0 only if it SUCCEEDED\n  spaceboy deploys show edp_... --log  # one deploy in full, with its log",
        )
        .action(async (action: string | undefined, deployId: string | undefined, options: { project?: string; limit: string; deploy?: string; log?: boolean; raw?: boolean; wait?: boolean; timeout: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            applyDeploysAction(action, deployId, options)
            if (options.wait && !options.deploy) {
                throw new CliError("--wait needs --deploy <deployId> (the id `push` or `deploy` printed, or see `spaceboy deploys`).", EXIT_USAGE)
            }
            if (options.deploy) {
                const deploy = options.wait
                    ? await waitForDeploy(options.deploy, Number(options.timeout))
                    : (await graphqlRequest<EnvironmentDeployByIdData>(environmentDeployByIdQuery, { input: { deployId: options.deploy } }))
                          .environmentDeployById
                const log = options.log
                    ? (await graphqlRequest<DeployLogData>(deployLogQuery, { input: { deployId: options.deploy } })).environmentDeployById.buildLog
                    : undefined
                // Waiting is asking "did it work?": the exit code answers, and
                // with --json a deploy that did not succeed is one error value
                // whose details are the deploy.
                const waitedUnsuccessfully = options.wait === true && deploy.status !== "SUCCEEDED"
                // A wait that succeeded ends with where the app answers, like
                // `push`: SUCCEEDED (with stage FINALIZING, the post-success
                // bookkeeping) is usable, so the wait returns on it at once.
                const endpoints = options.wait === true && deploy.status === "SUCCEEDED" ? await deployEndpoints(deploy) : undefined
                const url = endpoints?.appUrl ?? deploy.resultUrl ?? null
                if (json && !waitedUnsuccessfully) {
                    printJson({
                        ...deploy,
                        ...(options.wait === true && deploy.status === "SUCCEEDED" ? { url, ...(endpoints ? { endpoints } : {}) } : {}),
                        stageTimings: deployStageTimings(deploy),
                        ...(options.log ? { buildLog: log ?? null } : {}),
                    })
                } else if (!json) {
                    printDeploys([deploy])
                    if (endpoints) {
                        printEndpoints(endpoints)
                    } else if (options.wait === true && url !== null) {
                        printLine(`App:        ${url}`)
                    }
                    printDeployOutcome(deploy)
                    if (deploy.status === "FAILED") {
                        printLine(describeDeployFailure(deploy))
                    }
                    if (options.log) {
                        printLine(
                            log === null || log === undefined
                                ? "(No log is kept for this deploy: logs are kept for failed deploys. Step timings are shown above when recorded.)"
                                : logForTerminal(log, { tty: process.stdout.isTTY === true, raw: options.raw === true }),
                        )
                    }
                }
                if (waitedUnsuccessfully) {
                    throw new CliError(
                        deploy.status === "FAILED" ? describeDeployFailure(deploy) : `Deploy ${deploy.id} ended ${deploy.status}.`,
                        EXIT_FAILURE,
                        `DEPLOY_${deploy.status}`,
                        undefined,
                        { ...deploy, ...(options.log ? { buildLog: log ?? null } : {}) },
                    )
                }
                return
            }
            const data = await graphqlRequest<EnvironmentDeploysData>(environmentDeploysQuery, {
                input: { projectId: requireProjectId(options.project), limit: Number(options.limit) },
            })
            if (json) {
                printJson(data.environmentDeploys)
                return
            }
            printDeploys(data.environmentDeploys)
        })

    program
        .command("reviews")
        .description(
            "List recent production code reviews (pull request -> agent review -> merge -> deploy)",
        )
        .option("--project <projectId>", projectOptionDescription)
        .option("--limit <count>", "Max reviews to return", "10")
        .argument("[list]", "Optional: `reviews list` is the same as `reviews`")
        .action(async (list: string | undefined, options: { project?: string; limit: string }) => {
            assertListAlias("reviews", list)
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<RepoPromotionsData>(repoPromotionsQuery, {
                input: { projectId: requireProjectId(options.project), limit: Number(options.limit) },
            })
            if (json) {
                printJson(data.repoPromotions)
                return
            }
            printPromotions(data.repoPromotions)
        })
}

// ANSI escape sequences (CSI and OSC, in their ESC and one-character C1
// forms, and two-character ESC sequences), then every control character but
// newline and tab: C0 (CR included), DEL, C1, the bidi controls and
// U+2028/2029. The same set the deployer removes from failure reasons
// (extract-failure-reason.mjs stripControl). The whole log is one string
// here: an OSC that never ends stops at its line's end (and 512 characters),
// so a stray ESC ] cannot swallow every later line.
const logEscapePattern =
    // eslint-disable-next-line no-control-regex
    /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b\]|\u009d)[^\u0007\u001b\u009c\n]{0,512}(?:\u0007|\u001b\\|\u009c)?|\u001b[@-Z\\-_]/g
// eslint-disable-next-line no-control-regex
const logControlPattern = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g

/**
 * A deploy log (the build's own output) for `deploys --log`. On a terminal,
 * escape sequences and control characters are removed so the log cannot
 * recolour, retitle, move the cursor in or erase the owner's terminal (soak 6,
 * case E); newlines and tabs stay. Piped output, or `--raw`, gets the bytes
 * untouched.
 */
export function logForTerminal(log: string, options: { tty: boolean; raw: boolean }): string {
    if (!options.tty || options.raw) {
        return log
    }
    return log.replace(/\r\n/g, "\n").replace(logEscapePattern, "").replace(logControlPattern, "")
}

/**
 * Starts a reviewed production release (pull request + agent code review) and
 * streams its event timeline. Returns false when the project has no
 * environment branch to ship from, so the caller falls back to a direct
 * deploy.
 */
async function tryPromoteToProduction(options: {
    projectId: string
    wait: boolean
    timeoutMinutes: number
    json: boolean
}): Promise<boolean> {
    let promotion: GqlPromotion
    try {
        const data = await graphqlRequest<RequestPromotionData>(requestPromotionMutation, {
            input: {
                projectId: options.projectId,
                origin: "CLI",
                idempotencyKey: newIdempotencyKey(),
            },
        })
        promotion = data.userDidRequestRepoPromotion
    } catch (error) {
        // An unpublished project's release is refused until it is published;
        // the direct deploy below holds the publish flow (price, checkout,
        // --confirm-charge), so fall through to it.
        if (
            error instanceof CliError &&
            (error.apiCode === "FAILED_PRECONDITION" || usageBillingRefusalOf(error) !== undefined)
        ) {
            return false
        }
        throw error
    }
    printDiagnostic(
        `Release ${promotion.id}: ${promotion.sourceBranch} -> ${promotion.targetBranch} ` +
            `(an agent opens the pull request, a review agent checks the diff, approval merges + deploys production).`,
    )
    if (options.wait) {
        promotion = await waitForPromotion(promotion.id, options.timeoutMinutes)
    }
    if (options.json) {
        printJson(promotion)
    } else {
        printPromotions([promotion])
    }
    if (promotion.status === "FAILED") {
        throw new CliError(promotion.failureReason ?? "The release failed.", EXIT_FAILURE)
    }
    if (promotion.status === "REJECTED") {
        throw new CliError(
            `The review agent still requested changes after the automated fix cycle; nothing was deployed. ` +
                `The pull request stays open${promotion.prUrl ? `: ${promotion.prUrl}` : "."}` +
                (promotion.reviewSummary ? `\nReview summary: ${promotion.reviewSummary}` : ""),
            EXIT_FAILURE,
        )
    }
    if (promotion.status === "SUCCEEDED") {
        markPublished(options.projectId)
        printSuccess("Pull request merged and production deployed.")
    }
    return true
}

/**
 * Polls the release and prints each timeline event (pull request opened,
 * review verdicts, fix commits, merge, deploy) exactly once as it lands.
 */
async function waitForPromotion(promotionId: string, timeoutMinutes: number): Promise<GqlPromotion> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    const seenEventIds = new Set<string>()
    for (;;) {
        const [promotionData, eventsData] = await readThroughApiOutages(
            () =>
                Promise.all([
                    graphqlRequest<RepoPromotionByIdData>(repoPromotionByIdQuery, {
                        input: { promotionId },
                    }, { timeoutMs: apiRequestTimeouts.statusMs }),
                    graphqlRequest<RepoPromotionEventsData>(repoPromotionEventsQuery, {
                        input: { promotionId },
                    }, { timeoutMs: apiRequestTimeouts.statusMs }),
                ]),
            `Release ${promotionId}`,
            deadline,
            (last) =>
                new CliError(
                    `Could not read release ${promotionId} for ${timeoutMinutes} minutes (${last.message}); it may still be running. ` +
                        `Check it with: spaceboy reviews`,
                    EXIT_FAILURE,
                    "RELEASE_STATUS_UNKNOWN",
                    { kind: "run_command", value: "spaceboy reviews" },
                    { promotionId },
                ),
        )
        for (const event of eventsData.repoPromotionEvents) {
            if (!seenEventIds.has(event.id)) {
                seenEventIds.add(event.id)
                printDiagnostic(`[${event.kind}] ${event.message}`)
            }
        }
        const promotion = promotionData.repoPromotionById
        if (terminalPromotionStatuses.has(promotion.status)) {
            return promotion
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `Release ${promotionId} did not finish within ${timeoutMinutes} minutes (status ${promotion.status}).`,
            )
        }
        await sleep(deployPolling.intervalMs)
    }
}

function printPromotions(promotions: GqlPromotion[]): void {
    printTable(
        ["ID", "BRANCH", "STATUS", "PR", "VERDICT", "CREATED"],
        promotions.map((promotion) => [
            promotion.id,
            `${promotion.sourceBranch} -> ${promotion.targetBranch}`,
            promotion.status,
            promotion.prUrl ?? (promotion.prNumber ? `#${promotion.prNumber}` : "-"),
            promotion.verdict ?? "-",
            formatInstant(promotion.createdTime),
        ]),
    )
}

/**
 * Integration-gated deploy failures (Stripe key, Google OAuth, ...) are
 * fixed on the project's Connections page (app credentials moved there off
 * the organization page), so print that page for the user, or an agent
 * driving this CLI, to hand over as a link. Undefined when the failure is
 * not about a connection, or the server's message already says where.
 */
export function connectionsHint(reason: string, projectId: string): string | undefined {
    if (!/integration|connect/i.test(reason) || /spaceboy integrations |\/project\/settings\/integrations/.test(reason)) {
        return undefined
    }
    return `Connect it on the project's Connections page: ${dashboardUrl()}/project/settings/integrations?project=${encodeURIComponent(projectId)}`
}

export function parseTarget(raw: string): "DEVELOPMENT" | "PRODUCTION" {
    const target = raw.toUpperCase()
    if (target !== "DEVELOPMENT" && target !== "PRODUCTION") {
        throw new CliError(
            `Unknown deploy target "${raw}". Use development or production.`,
            EXIT_USAGE,
        )
    }
    return target
}

async function findActiveDeployId(
    projectId: string | undefined,
    rawTarget: string,
): Promise<string> {
    const target = parseTarget(rawTarget)
    const data = await graphqlRequest<EnvironmentDeploysData>(environmentDeploysQuery, {
        input: { projectId: requireProjectId(projectId, undefined, "--deploy <deployId>"), limit: 20 },
    })
    const active = data.environmentDeploys.find(
        (deploy) => deploy.environmentMode === target && activeStatuses.has(deploy.status),
    )
    if (!active) {
        throw new CliError(
            `No active ${target.toLowerCase()} deploy found for this project.`,
            EXIT_FAILURE,
        )
    }
    return active.id
}

export async function findLatestDeployForTarget(
    projectId: string,
    target: "DEVELOPMENT" | "PRODUCTION",
): Promise<GqlDeploy | undefined> {
    const data = await graphqlRequest<EnvironmentDeploysData>(environmentDeploysQuery, {
        input: { projectId, limit: 50 },
    })
    // Newest first; any deploy pins the environment id + name for the target.
    return data.environmentDeploys.find((deploy) => deploy.environmentMode === target)
}

// Typed confirmation for destructive commands. Non-interactive shells (CI,
// agents) must pass --force explicitly instead of piping input.
async function promptForConfirmation(question: string): Promise<string> {
    if (!process.stdin.isTTY) {
        throw new CliError(
            "This command needs interactive confirmation. Re-run with --force to skip it.",
            EXIT_USAGE,
        )
    }
    const { createInterface } = await import("node:readline/promises")
    const readline = createInterface({ input: process.stdin, output: process.stderr })
    try {
        return await readline.question(question)
    } finally {
        readline.close()
    }
}

/** How long a wait may stay silent before it says it is still going. */
export const deployHeartbeat = { intervalMs: 60_000 }

/** What to expect of a stage that is slow and otherwise silent. */
const stageExpectations: Record<string, string> = {
    // Measured, not hoped for: Cloud Build packages the functions on every
    // backend deploy (2 to 4 minutes once the deployer ships a lockfile with
    // the source; up to 9 before, or with a busy platform). A deploy whose
    // backend did not change skips this stage.
    DEPLOYING_BACKEND:
        "building and rolling out the functions usually takes 2 to 8 minutes; a line follows every minute",
}

/** The command that picks up waiting on a deploy after this process stopped. */
export function resumeWaitCommand(deployId: string): string {
    return `spaceboy deploys --deploy ${deployId} --wait`
}

/**
 * One read of a poll loop that rides out API outages: a TransientApiError
 * (network failure, HTTP 5xx/429, a non-JSON gateway page) is retried with
 * backoff until `deadline`, because the thing being watched keeps running on
 * the server either way. Any other error (auth, a refusal) is thrown at once.
 * Exported for tests.
 */
export async function readThroughApiOutages<T>(
    read: () => Promise<T>,
    what: string,
    deadline: number,
    giveUp: (last: TransientApiError) => CliError,
): Promise<T> {
    for (let failures = 0; ; ) {
        try {
            const value = await read()
            if (failures > 0) {
                printDiagnostic(`${what}: the API is answering again (after ${failures} failed read(s)).`)
            }
            return value
        } catch (error) {
            if (!(error instanceof TransientApiError)) {
                throw error
            }
            failures++
            if (Date.now() > deadline) {
                throw giveUp(error)
            }
            const delayMs = Math.min(deployPolling.maxBackoffMs, deployPolling.intervalMs * 2 ** Math.min(failures - 1, 10))
            if (failures === 1 || failures % 5 === 0) {
                printDiagnostic(
                    `${what}: ${error.message} Retrying (attempt ${failures + 1}); this is the status read failing, not the work, which carries on on the server.`,
                )
            }
            // A timed-out read already waited its whole timeout; ask again at once.
            if (!(error.timedOut && failures === 1)) {
                await sleep(delayMs)
            }
        }
    }
}

export async function waitForDeploy(deployId: string, timeoutMinutes: number): Promise<GqlDeploy> {
    const startedAt = Date.now()
    const deadline = startedAt + timeoutMinutes * 60_000
    let lastPhase: string | null = null
    let lastHold: string | null = null
    let lastPrintedAt = startedAt
    for (;;) {
        const data = await readThroughApiOutages(
            () => graphqlRequest<EnvironmentDeployByIdData>(
                    environmentDeployByIdQuery,
                    { input: { deployId } },
                    { timeoutMs: apiRequestTimeouts.statusMs },
                ),
            `Deploy ${deployId}`,
            deadline,
            (last) =>
                new CliError(
                    `Could not read deploy ${deployId} for the last ${timeoutMinutes} minutes (${last.message}). ` +
                        `Its last known status was ${lastPhase ?? "unknown"}; it may still finish on its own. ` +
                        `Resume waiting with: ${resumeWaitCommand(deployId)}`,
                    EXIT_WAIT_ENDED,
                    "DEPLOY_STATUS_UNKNOWN",
                    { kind: "run_command", value: resumeWaitCommand(deployId) },
                    { deployId, lastKnownStatus: lastPhase },
                ),
        )
        const deploy = data.environmentDeployById
        // A line per change of status or stage (QUEUED and PROVISIONING_INFRA
        // have no stage), and a heartbeat when a minute passes without one.
        const phase = deploy.stage ? `${deploy.status} (${deploy.stage})` : deploy.status
        if (phase !== lastPhase) {
            lastPhase = phase
            lastPrintedAt = Date.now()
            const expectation = deploy.status === "RUNNING" && deploy.stage ? stageExpectations[deploy.stage] : undefined
            printDiagnostic(`Deploy ${deploy.id}: ${phase}${expectation ? `: ${expectation}` : ""}`)
        }
        // Why a deploy that has not started is waiting (e.g. its place in
        // line for a database slot), printed whenever it changes.
        const hold = !terminalStatuses.has(deploy.status) ? deploy.holdReason ?? null : null
        if (hold !== null && hold !== lastHold) {
            lastPrintedAt = Date.now()
            printDiagnostic(`Deploy ${deploy.id}: ${hold}`)
        }
        lastHold = hold
        if (!terminalStatuses.has(deploy.status) && Date.now() - lastPrintedAt >= deployHeartbeat.intervalMs) {
            lastPrintedAt = Date.now()
            const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000))
            printDiagnostic(`Deploy ${deploy.id}: still ${phase}, ${minutes} min so far`)
        }
        if (terminalStatuses.has(deploy.status)) {
            return deploy
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `Deploy ${deployId} did not finish within ${timeoutMinutes} minutes (status ${phase}); it is still running on the server. ` +
                    `Resume waiting with: ${resumeWaitCommand(deployId)}`,
                EXIT_WAIT_ENDED,
                "DEPLOY_WAIT_TIMEOUT",
                { kind: "run_command", value: resumeWaitCommand(deployId) },
                { deployId, status: deploy.status, stage: deploy.stage },
            )
        }
        await sleep(deployPolling.intervalMs)
    }
}

/**
 * The deploy's notices (warnings for a deploy that went ahead, e.g.
 * SIGN_IN_MAIL_KERNEL_TOO_OLD). Best-effort: an older API, or a read
 * failure, gives none rather than failing the command.
 */
export async function deployNotices(deployId: string): Promise<GqlDeployNotice[]> {
    try {
        const data = await graphqlRequest<EnvironmentDeployNoticesData>(environmentDeployNoticesQuery, {
            input: { deployId },
        }, { timeoutMs: apiRequestTimeouts.statusMs })
        const notices = data?.environmentDeployById?.notices
        return Array.isArray(notices) ? notices : []
    } catch {
        return []
    }
}

/** Notices that report a fact rather than a problem (server: DevSigninBroker.ts). */
const informationalNoticeCodes = new Set(["DEV_SIGNIN_SCOPES_GRANTED"])

/**
 * Prints each notice on stderr: code and what is wrong, the exact fix, the
 * doc. Informational notices print as a NOTE with how to change it.
 */
export function printDeployNotices(notices: GqlDeployNotice[]): void {
    for (const notice of notices) {
        const informational = informationalNoticeCodes.has(notice.code)
        printDiagnostic(`${informational ? "NOTE" : "WARNING"} ${notice.code}: ${notice.message}`)
        printDiagnostic(`  ${informational ? "Change:" : "Fix: "} ${notice.nextCommand}`)
        printDiagnostic(`  Docs: ${notice.url}`)
    }
}

/** A list-style command given a word: only `list` (or `ls`) is accepted, meaning the command itself. */
export function assertListAlias(command: string, word: string | undefined): void {
    if (word !== undefined && word !== "list" && word !== "ls") {
        throw new CliError(`Unknown \`${command}\` argument "${word}": \`${command}\` lists; \`${command} list\` means the same.`, EXIT_USAGE)
    }
}

/**
 * `deploys list`, `deploys show <id>` and `deploys wait <id>`: the words
 * agents reach for, mapped onto the flags (`deploys`, `--deploy <id>`,
 * `--deploy <id> --wait`).
 */
export function applyDeploysAction(
    action: string | undefined,
    deployId: string | undefined,
    options: { deploy?: string; wait?: boolean },
): void {
    if (action === undefined || action === "list" || action === "ls") {
        if (deployId !== undefined) {
            throw new CliError(`\`deploys ${action ?? ""}\` takes no deploy id; to see one deploy: spaceboy deploys show ${deployId}`, EXIT_USAGE)
        }
        return
    }
    if (action === "show" || action === "wait") {
        if (deployId === undefined) {
            throw new CliError(`\`deploys ${action}\` needs a deploy id (from \`push\`, \`deploy\` or \`spaceboy deploys\`): spaceboy deploys ${action} <deployId>`, EXIT_USAGE)
        }
        options.deploy = deployId
        if (action === "wait") {
            options.wait = true
        }
        return
    }
    if (/^edp_/.test(action) && deployId === undefined) {
        options.deploy = action
        return
    }
    throw new CliError(`Unknown \`deploys\` action "${action}": use list, show <deployId> or wait <deployId>.`, EXIT_USAGE)
}

export function printDeploys(deploys: GqlDeploy[]): void {
    printTable(
        ["ID", "ENVIRONMENT", "STATUS", "TRIGGER", "COMMIT", "URL", "CREATED"],
        deploys.map((deploy) => [
            deploy.id,
            `${deploy.environmentName} (${deploy.environmentMode})`,
            deploy.status + (deploy.stage ? `/${deploy.stage}` : ""),
            deploy.trigger ?? "-",
            deploy.commitSha ? deploy.commitSha.slice(0, 7) : "-",
            deploy.resultUrl ?? "-",
            formatInstant(deploy.createdTime),
        ]),
    )
    for (const deploy of deploys) {
        if (deploy.holdReason && !terminalStatuses.has(deploy.status)) {
            printLine(`  ${deploy.id} waiting: ${deploy.holdReason}`)
        }
        if (deploy.status === "FAILED") {
            const where = [deploy.failureStage, deploy.failureClass].filter(Boolean).join(", ")
            const firstLine = readableFailureReason(deploy.failureReason ?? "no reason recorded").split("\n")[0]
            printLine(`  ${deploy.id} failed${where ? ` (${where})` : ""}: ${firstLine}`)
            if (deploy.logCommand) {
                printLine(`    log: ${deploy.logCommand}`)
            }
        }
    }
}

// The deploy script's own line numbers and status, logged next to the failure
// (older records carry them as a line of the reason).
const internalLineDetail = /main shell line \d+, status \d+/

/**
 * The reason a FAILED deploy recorded, without the deploy script's internal
 * line detail (the whole record is in `--json`). The first line stays the
 * platform's own headline: the lines after it are log text, which a build can
 * write, so they are never promoted over it (the deployer labels and marks
 * them as an excerpt).
 */
function readableFailureReason(reason: string): string {
    return reason
        .split("\n")
        .filter((line) => !internalLineDetail.test(line))
        .join("\n")
}

/** The failure a FAILED deploy reports: stage, class, the platform's headline, the excerpt and where the log is. */
export function describeDeployFailure(deploy: GqlDeploy): string {
    const where = [deploy.failureStage, deploy.failureClass].filter(Boolean).join(", ")
    const reason = readableFailureReason(deploy.failureReason ?? "Deploy failed (no reason was recorded).")
    const log = deploy.logCommand ? `\nLog: ${deploy.logCommand}` : ""
    return `${where ? `Deploy failed at ${where}: ` : ""}${reason}${log}`
}

export interface DeployStageTiming {
    /** STARTING is the time before the first stage report (queueing, provisioning). */
    stage: string
    seconds: number
    /** Sub-steps the job and the launch reported for the stage, in recorded order; absent when none. */
    steps?: { name: string; ms: number }[]
}

/**
 * How long each stage of a deploy took, from its stage history: a stage
 * lasts until the next one is reported, and the last until the deploy
 * finished (or now, while it runs). Empty when the server sent no history.
 * CLONING includes starting the deploy machine.
 */
export function deployStageTimings(deploy: GqlDeploy, now: number = Date.now()): DeployStageTiming[] {
    const history = (deploy.stageHistory ?? [])
        .map((event) => ({ stage: event.stage, at: Date.parse(event.at), steps: event.steps ?? [] }))
        .filter((event) => Number.isFinite(event.at))
        .sort((a, b) => a.at - b.at)
    const created = Date.parse(deploy.createdTime)
    if (history.length === 0 || !Number.isFinite(created)) {
        return []
    }
    const finished = deploy.finishedAt ? Date.parse(deploy.finishedAt) : now
    const marks = [{ stage: "STARTING", at: created }, ...history]
    const timings: DeployStageTiming[] = []
    marks.forEach((mark, index) => {
        const end = marks[index + 1]?.at ?? finished
        const seconds = Math.max(0, Math.round((end - mark.at) / 1000))
        const steps = "steps" in mark ? mark.steps : []
        const previous = timings.find((timing) => timing.stage === mark.stage)
        const target = previous ?? { stage: mark.stage, seconds: 0 }
        target.seconds += seconds
        for (const step of steps) {
            const known = (target.steps ??= []).find((candidate) => candidate.name === step.name)
            if (known) {
                known.ms = step.ms
            } else {
                target.steps.push({ name: step.name, ms: step.ms })
            }
        }
        if (!previous) {
            timings.push(target)
        }
    })
    return timings
}

function formatSeconds(seconds: number): string {
    return seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`
}

/** "Stage times: CLONING 1m26s, ...; total 9m47s", or undefined without a history. */
export function formatDeployStageTimings(deploy: GqlDeploy): string | undefined {
    const timings = deployStageTimings(deploy)
    if (timings.length === 0) {
        return undefined
    }
    const total = timings.reduce((sum, timing) => sum + timing.seconds, 0)
    return `Stage times: ${timings.map((timing) => `${timing.stage} ${formatSeconds(timing.seconds)}`).join(", ")}; total ${formatSeconds(total)}`
}

/**
 * "  CLONING: launch:machine-start 41.2s, clone 2.1s", one line per stage that has steps, then
 * "  launch: pooled" or "  launch: cold" (how the deploy machine was obtained; the pooled/cold
 * markers are not timings).
 */
export function formatDeployStepTimings(deploy: GqlDeploy): string[] {
    const markers = new Set(["launch:pooled", "launch:cold"])
    const all = deployStageTimings(deploy).flatMap((timing) => timing.steps ?? [])
    const lines = deployStageTimings(deploy)
        .map((timing) => ({ stage: timing.stage, steps: (timing.steps ?? []).filter((step) => !markers.has(step.name)) }))
        .filter((timing) => timing.steps.length > 0)
        .map((timing) => `  ${timing.stage}: ${timing.steps.map((step) => `${step.name} ${(step.ms / 1000).toFixed(1)}s`).join(", ")}`)
    const launch = all.find((step) => markers.has(step.name))
    if (launch) {
        lines.push(`  launch: ${launch.name === "launch:pooled" ? "pooled" : "cold"}`)
    }
    return lines
}

/** What a finished deploy did with the backend, when it did not deploy it, and how long each stage took. */
export function printDeployOutcome(deploy: GqlDeploy): void {
    const stageTimes = terminalStatuses.has(deploy.status) ? formatDeployStageTimings(deploy) : undefined
    if (stageTimes) {
        printDiagnostic(stageTimes)
        for (const line of formatDeployStepTimings(deploy)) {
            printDiagnostic(line)
        }
    }
    const pipeline = describePipeline(deploy.pipeline)
    if (pipeline) {
        printDiagnostic(pipeline)
    }
    if (deploy.backendOutcome === "SKIPPED_UNCHANGED") {
        const serving = deploy.backendServingCommitSha ? deploy.backendServingCommitSha.slice(0, 7) : "the last shipped commit"
        printDiagnostic(
            `Backend unchanged since ${serving}: migrations and functions were not redeployed; the backend of ${serving} is serving. ` +
                "Secret or setting changes still redeploy it.",
        )
    }
}

/**
 * What the deployer's backend leg did, in words, for the paths the backend
 * outcome alone does not say. undefined for a full deploy, the frontend-only
 * path (printed from backendOutcome) and older servers.
 */
export function describePipeline(pipeline: string | null | undefined): string | undefined {
    switch (pipeline) {
        case "partial-backend":
            return "Backend: only the functions whose code changed were rebuilt; the rest kept serving."
        case "config-only":
            return "Backend: code unchanged; the new settings and secrets were applied to the running functions without a rebuild."
        case "no-backend-change":
            return "Backend: unchanged; every function already serves this code and these settings."
        case "dev-service":
            return "Backend: the new code serves from this development environment's one service (no functions build)."
        default:
            return undefined
    }
}

/** Longest a deploy request waits for the environment's deploy in flight, per attempt. */
const queueAttempts = 3

/**
 * Requests a deploy that never silently attaches to another deploy in
 * flight: the server refuses with DEPLOY_IN_PROGRESS (whenBusy REFUSE), and
 * with `queue` this waits for that deploy (its stage changes and a heartbeat
 * are printed, bounded by queueTimeoutMinutes) and then asks again.
 */
export async function requestDeployQueued(request: {
    projectId: string
    target: "DEVELOPMENT" | "PRODUCTION"
    trigger: "CLI_PUSH" | "CLI_DEPLOY"
    confirmChargeUsd?: number
    /** `push`: the adoption this deploy follows (the server answers with that push's deploy). */
    pushAdoptionId?: string
    queue: boolean
    queueTimeoutMinutes: number
}): Promise<RequestDeployData> {
    let pushAdoptionId = request.pushAdoptionId
    for (let attempt = 1; ; attempt++) {
        try {
            return await graphqlRequest<RequestDeployData>(requestDeployMutation, {
                input: {
                    projectId: request.projectId,
                    target: request.target,
                    trigger: request.trigger,
                    whenBusy: "REFUSE",
                    idempotencyKey: newIdempotencyKey(),
                    ...(request.confirmChargeUsd !== undefined ? { confirmChargeUsd: request.confirmChargeUsd } : {}),
                    ...(pushAdoptionId !== undefined ? { pushAdoptionId } : {}),
                },
            })
        } catch (error) {
            // An older server does not know pushAdoptionId: ask again without it.
            if (pushAdoptionId !== undefined && isUnknownInputFieldError(error, "pushAdoptionId")) {
                pushAdoptionId = undefined
                attempt--
                continue
            }
            const busy = deployInProgressOf(error)
            if (!busy || !request.queue || attempt >= queueAttempts) {
                throw error
            }
            const what = busy.stage ? `${busy.status} (${busy.stage})` : busy.status
            const by = busy.trigger ? `, started by ${busy.trigger}` : ""
            const commit = busy.commitSha ? ` at ${busy.commitSha.slice(0, 7)}` : ""
            printDiagnostic(
                `Another ${request.target.toLowerCase()} deploy is in progress: ${busy.deployId}${commit} is ${what}${by}. ` +
                    `This deploy is queued behind it (position ${busy.queuePosition}) and starts when it finishes; waiting up to ${request.queueTimeoutMinutes} min.`,
            )
            const finished = await waitForDeploy(busy.deployId, request.queueTimeoutMinutes)
            printDiagnostic(`Deploy ${busy.deployId} finished ${finished.status}; starting this deploy.`)
        }
    }
}

function deployInProgressOf(error: unknown): DeployInProgressRefusal | undefined {
    if (error instanceof CliError && error.apiCode === "DEPLOY_IN_PROGRESS") {
        return error.details as DeployInProgressRefusal
    }
    return undefined
}

export interface DeployEndpoints {
    appUrl: string | null
    graphqlUrl: string | null
    /** The built-in sign-in service (/otp, /verify, /token ...); null when the API address is not the usual shape. */
    authUrl: string | null
    /** Append an exported function's name, e.g. hooks__request__api. */
    functionsBaseUrl: string | null
}

/** The sign-in service sits beside the GraphQL API: the same address with `auth__request__api` as the function. */
export function authUrlOf(graphqlUrl: string | null): string | null {
    const suffix = "graphql__request__api"
    return graphqlUrl !== null && graphqlUrl.endsWith(suffix) ? `${graphqlUrl.slice(0, -suffix.length)}auth__request__api` : null
}

/**
 * Where a succeeded deploy answers: the web app, the GraphQL API, and the
 * base every exported HTTP function's URL starts with. Best-effort: a read
 * failure (older API, member role) leaves the deploy output unchanged.
 */
export async function deployEndpoints(deploy: GqlDeploy): Promise<DeployEndpoints | undefined> {
    try {
        const data = await graphqlRequest<EnvironmentInfrastructureData>(environmentInfrastructureQuery, {
            input: { environmentId: deploy.environmentId },
        }, { timeoutMs: apiRequestTimeouts.statusMs })
        const infra = data.environmentInfrastructure
        const graphqlUrl = infra?.graphqlUrl ?? null
        return {
            appUrl: deploy.resultUrl ?? infra?.hostingUrl ?? null,
            graphqlUrl,
            authUrl: authUrlOf(graphqlUrl),
            functionsBaseUrl:
                graphqlUrl !== null && graphqlUrl.endsWith("graphql__request__api")
                    ? graphqlUrl.slice(0, -"graphql__request__api".length)
                    : null,
        }
    } catch {
        return undefined
    }
}

export function printEndpoints(endpoints: DeployEndpoints): void {
    if (endpoints.appUrl) {
        printLine(`App:        ${endpoints.appUrl}`)
    }
    if (endpoints.graphqlUrl) {
        printLine(`GraphQL:    ${endpoints.graphqlUrl}`)
    }
    if (endpoints.authUrl) {
        printLine(`Auth:       ${endpoints.authUrl}  (native apps: see AGENTS.md, "Calling the backend from a native app")`)
    }
    if (endpoints.functionsBaseUrl) {
        printLine(
            `Functions:  ${endpoints.functionsBaseUrl}<export name>  (e.g. ${endpoints.functionsBaseUrl}hooks__request__api)`,
        )
    }
}

interface RoomNotice {
    state: "WARNING" | "OVER"
    message: string
    usage: Array<{ key: string; label: string; unit: string; used: number; included: number; percent: number }>
    addCapacityCommand: string
    capacityPrice: { amount: number; currency: string; interval: string }
}

/** What a published project's backend does when idle (organizations billed per published project). */
export const SCALE_TO_ZERO_NOTE =
    "Backends scale to zero when idle: no instance is kept warm (a minimum-instances setting is lowered to 0), so the first request after a quiet spell starts one, which can take 5–11 seconds. To keep a function warm on production (always-on, billed per function a month and not counted as backend time; the command states the price before charging): spaceboy environments keep-warm production --functions graphql__request__api."

/**
 * The published project's billing notes after a production deploy:
 * scale-to-zero (always, on that model) and its room when not OK.
 * Best-effort: older APIs and organizations on their existing billing return nothing.
 */
async function projectRoomNotice(projectId: string): Promise<{ room?: RoomNotice; scaling?: { minInstances: 0; note: string } }> {
    try {
        const account = await resolveAccount()
        const billing = (await graphqlRequest<UsageBillingData>(usageBillingQuery, { input: { accountId: account.id } }))
            .usageBilling
        const project = billing.publishedProjects.find((entry) => entry.projectId === projectId)
        const scaling = billing.model === "USAGE" ? { minInstances: 0 as const, note: SCALE_TO_ZERO_NOTE } : undefined
        if (!project || project.usageState === "OK" || project.includedRoomExemptUntil) {
            return { scaling }
        }
        const busiest = [...project.usage].sort((a, b) => b.percent - a.percent)[0]
        const what = busiest ? `${Math.round(busiest.percent)}% of its included ${busiest.label.toLowerCase()}` : "its included room"
        const consequence = project.usageState === "OVER" ? " It keeps running." : ""
        return {
            scaling,
            room: {
                state: project.usageState,
                message: `This project uses ${what}.${consequence} More room: \`${project.addCapacityCommand}\` ($${billing.capacityPrice.amount} a month).`,
                usage: project.usage,
                addCapacityCommand: project.addCapacityCommand,
                capacityPrice: billing.capacityPrice,
            },
        }
    } catch {
        return {}
    }
}

function announcePaymentRequired(refusal: UsageBillingRefusal, json: boolean, status: ProjectPaymentStatus | undefined): void {
    const url = refusal.checkoutUrl ?? refusal.billingPageUrl ?? ""
    const expiresAt = refusal.expiresAt ?? status?.checkoutExpiresAt ?? null
    if (json) {
        printJsonLine({
            event: "payment_required",
            ...paymentRequiredFields(refusal.projectId, refusal.amountUsd ?? null, url, status, expiresAt),
            ...(!status && refusal.projectName ? { projectName: refusal.projectName, organizationName: refusal.organizationName } : {}),
            ...(refusal.checkoutReused ? { reused: true } : {}),
            ...(refusal.checkoutReplacedExpired ? { previousLinkExpired: true } : {}),
        })
        return
    }
    const what = status ? `${status.projectName} (${status.organizationName})` : refusal.projectName ? `${refusal.projectName} (${refusal.organizationName ?? ""})` : refusal.projectId
    const lead = refusal.checkoutReused
        ? "The card link for it is still open (the same one as before):"
        : refusal.checkoutReplacedExpired
          ? "The earlier card link expired unpaid, so this is a new one:"
          : "A person adds a card once here:"
    printLine(
        `Publishing ${what} costs ${refusal.amountUsd === undefined ? "a monthly price (the card page states it)" : `$${refusal.amountUsd} a month`}, renewing monthly until cancelled. ${lead}`,
    )
    printLine("")
    printLine(`  ${url}`)
    printLine("")
    printDiagnostic(
        "Waiting for the payment; the deploy continues by itself within seconds of it (Ctrl-C stops waiting; `spaceboy billing wait --project " +
            `${refusal.projectId}\` re-attaches)…`,
    )
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
