import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    AccountActivityTasksData,
    GqlTaskCiVerification,
    GqlTrackedTask,
    GqlTrackedTaskEvent,
    LaunchProjectTaskData,
    ProjectTrackedTasksData,
    TrackedTaskData,
    TrackedTaskEventsData,
    accountActivityTasksQuery,
    launchProjectTaskMutation,
    projectTrackedTasksQuery,
    trackedTaskEventsQuery,
    trackedTaskQuery,
} from "../operations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printTable } from "../output.js"
import { projectOptionDescription, requireProjectId } from "../projectLink.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

const pollIntervalMs = 3_000
const defaultTimeoutMinutes = 30

/**
 * How far back `tasks list` shows finished tasks by default. A completed
 * task must not just vanish from the list (a poller that missed the
 * transition would spin forever on a task that "disappeared"); a day
 * covers any sane polling cadence while keeping the list current.
 */
const defaultRecentHours = 24

// NEEDS_ATTENTION is a resting state too: the agent work stopped and the
// user must step in, so a watch loop should return rather than spin.
const terminalStatuses = new Set(["COMPLETED", "FAILED", "CANCELED", "NEEDS_ATTENTION"])

export function registerTasksCommands(program: Command): void {
    const tasks = program
        .command("tasks")
        .description(
            "Observe tracked tasks (the dashboard's activity hub, from the terminal). "
                + "Follow a running task with: spaceboy tasks watch <taskId>",
        )

    tasks
        .command("list", { isDefault: true })
        .description(
            "Tracked tasks for the organization (or one project): active ones plus "
                + "tasks finished in the last 24h, so a completed task never just vanishes",
        )
        .option("--project <projectId>", "Only tasks for this project")
        .option(
            "--recent-hours <hours>",
            "How far back to include finished tasks (0 = active only)",
            String(defaultRecentHours),
        )
        .action(async (options: { project?: string; recentHours: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const recentHours = Number(options.recentHours)
            if (!Number.isFinite(recentHours) || recentHours < 0) {
                throw new CliError("--recent-hours must be a non-negative number.", EXIT_USAGE)
            }
            const account = await resolveAccount()
            let taskList: GqlTrackedTask[]
            if (options.project) {
                const data = await graphqlRequest<ProjectTrackedTasksData>(
                    projectTrackedTasksQuery,
                    {
                        input: {
                            accountId: account.id,
                            projectId: options.project,
                            includeFinishedWithinHours: recentHours,
                        },
                    },
                )
                taskList = data.projectTrackedTasks
            } else {
                const data = await graphqlRequest<AccountActivityTasksData>(
                    accountActivityTasksQuery,
                    { input: { accountId: account.id, includeFinishedWithinHours: recentHours } },
                )
                taskList = data.accountActivity.tasks
            }
            if (json) {
                printJson(taskList)
                return
            }
            if (taskList.length === 0) {
                printDiagnostic(
                    recentHours > 0
                        ? `No active tasks and none finished in the last ${recentHours}h. Start one with: spaceboy task <text> --project <projectId>`
                        : "No active tasks. Start one with: spaceboy task <text> --project <projectId>",
                )
                return
            }
            printTasksTable(taskList)
            if (recentHours > 0) {
                printDiagnostic(
                    `Includes tasks finished in the last ${recentHours}h (FINISHED column); widen with --recent-hours.`,
                )
            }
            printDiagnostic("Follow a running task with: spaceboy tasks watch <taskId>")
        })

    tasks
        .command("show <taskId>")
        .description("One tracked task with its event timeline")
        .action(async (taskId: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const [taskData, eventsData] = await Promise.all([
                graphqlRequest<TrackedTaskData>(trackedTaskQuery, { input: { taskId } }),
                graphqlRequest<TrackedTaskEventsData>(trackedTaskEventsQuery, {
                    input: { taskId },
                }),
            ])
            if (json) {
                printJson({ task: taskData.trackedTask, events: eventsData.trackedTaskEvents })
                return
            }
            printTaskDetail(taskData.trackedTask)
            if (eventsData.trackedTaskEvents.length > 0) {
                printLine("")
                printLine("Timeline:")
                for (const event of eventsData.trackedTaskEvents) {
                    printLine(formatEventLine(event))
                }
            }
        })

    tasks
        .command("watch <taskId>")
        .description("Follow a tracked task until it finishes (exit 0 completed, 1 otherwise)")
        .option(
            "--timeout <minutes>",
            "How long to follow before giving up",
            String(defaultTimeoutMinutes),
        )
        .action(async (taskId: string, options: { timeout: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const finished = await watchTask(taskId, Number(options.timeout))
            if (json) {
                printJson(finished)
            } else {
                printTaskDetail(finished)
            }
            if (finished.status !== "COMPLETED") {
                throw new CliError(
                    finished.resultSummary ?? `The task ended with status ${finished.status}.`,
                    EXIT_FAILURE,
                )
            }
        })

    program
        .command("task <text>")
        .description(
            "Hand the project's workspace agent a tracked task (no session needed; see: spaceboy tasks)",
        )
        .option("--project <projectId>", projectOptionDescription)
        .option("--label <label>", "Card label (defaults to the first line of the text)")
        .option("--wait", "Follow the task until it finishes")
        .option(
            "--timeout <minutes>",
            "How long --wait follows before giving up",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (
                text: string,
                options: { project?: string; label?: string; wait?: boolean; timeout: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const data = await graphqlRequest<LaunchProjectTaskData>(
                    launchProjectTaskMutation,
                    {
                        input: {
                            projectId: requireProjectId(options.project),
                            kind: "WORKSPACE_TASK",
                            origin: "CLI",
                            prompt: text,
                            label: options.label,
                            idempotencyKey: newIdempotencyKey(),
                        },
                    },
                )
                const task = data.launchProjectTask
                if (!options.wait) {
                    if (json) {
                        printJson(task)
                    } else {
                        printLine(`Task ${task.id}: ${task.label}`)
                        printDiagnostic(`Follow it with: spaceboy tasks watch ${task.id}`)
                    }
                    return
                }
                printDiagnostic(`Task ${task.id}: ${task.label}`)
                const finished = await watchTask(task.id, Number(options.timeout))
                if (json) {
                    printJson(finished)
                } else {
                    printTaskDetail(finished)
                }
                if (finished.status !== "COMPLETED") {
                    throw new CliError(
                        finished.resultSummary ?? `The task ended with status ${finished.status}.`,
                        EXIT_FAILURE,
                    )
                }
            },
        )
}

/**
 * Polls the task until it reaches a terminal status, echoing stage changes
 * and new timeline events to stderr — the deploy/build watch pattern.
 */
export async function watchTask(taskId: string, timeoutMinutes: number): Promise<GqlTrackedTask> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    let lastStage: string | null = null
    let seenEventIds = new Set<string>()
    let firstPoll = true
    for (;;) {
        const [taskData, eventsData] = await Promise.all([
            graphqlRequest<TrackedTaskData>(trackedTaskQuery, { input: { taskId } }),
            graphqlRequest<TrackedTaskEventsData>(trackedTaskEventsQuery, { input: { taskId } }),
        ])
        const task = taskData.trackedTask
        // The first poll's history is context, not progress; seed silently.
        if (firstPoll) {
            seenEventIds = new Set(eventsData.trackedTaskEvents.map((event) => event.id))
            firstPoll = false
        } else {
            for (const event of eventsData.trackedTaskEvents) {
                if (!seenEventIds.has(event.id)) {
                    seenEventIds.add(event.id)
                    printDiagnostic(formatEventLine(event))
                }
            }
        }
        if (task.stage && task.stage !== lastStage) {
            lastStage = task.stage
            printDiagnostic(`Task ${task.id}: ${task.status} (${task.stage})`)
        }
        if (terminalStatuses.has(task.status)) {
            return task
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `The task did not finish within ${timeoutMinutes} minutes. Follow up with: spaceboy tasks watch ${taskId}`,
            )
        }
        await sleep(pollIntervalMs)
    }
}

function printTasksTable(taskList: GqlTrackedTask[]): void {
    printTable(
        ["ID", "STATUS", "KIND", "ORIGIN", "STAGE", "FINISHED", "LABEL"],
        taskList.map((task) => [
            task.id,
            task.status,
            task.kind,
            task.origin ?? "-",
            task.stage ?? "-",
            task.finishedAt ? formatInstant(task.finishedAt) : "-",
            task.label,
        ]),
    )
}

function printTaskDetail(task: GqlTrackedTask): void {
    printLine(`${task.label}`)
    printLine(`  id:        ${task.id}`)
    printLine(`  status:    ${task.status}${task.stage ? ` (${task.stage})` : ""}`)
    printLine(`  kind:      ${task.kind}`)
    printLine(`  origin:    ${task.origin ?? "-"}`)
    if (task.projectId) {
        printLine(`  project:   ${task.projectId}`)
    }
    if (task.workspaceConversationId) {
        printLine(`  agent:     spaceboy agent tail --conversation ${task.workspaceConversationId}`)
    }
    if (task.ciVerification) {
        printLine(`  repo CI:   ${formatCiVerification(task.ciVerification)}`)
    }
    printLine(`  created:   ${formatInstant(task.createdTime)}`)
    if (task.finishedAt) {
        printLine(`  finished:  ${formatInstant(task.finishedAt)}`)
    }
    if (task.resultSummary) {
        printLine(`  result:    ${task.resultSummary}`)
    }
}

/**
 * The post-merge CI gate's state, in the words the platform's task events
 * use: a merged task holds until the repo's own ci.yml run on the merge
 * commit produces a verdict.
 */
function formatCiVerification(ci: GqlTaskCiVerification): string {
    const sha = ci.mergeCommitSha ? ci.mergeCommitSha.slice(0, 7) : undefined
    switch (ci.state) {
        case "VERIFYING":
            return `verifying CI on main${sha ? ` (merge ${sha})` : ""}`
        case "GREEN":
            return `green${sha ? ` on ${sha}` : ""}`
        case "FIX_DISPATCHED":
            return `red${sha ? ` on ${sha}` : ""}; automatic fix run dispatched`
        case "CLOSED_ON_PIPELINE":
            return `closed on the pipeline's own outcome (no CI verdict${sha ? ` on ${sha}` : ""})`
        default:
            return ci.state
    }
}

function formatEventLine(event: GqlTrackedTaskEvent): string {
    return `[${formatInstant(event.createdTime)}] ${event.kind}: ${event.message}`
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
