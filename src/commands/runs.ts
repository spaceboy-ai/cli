import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE } from "../errors.js"
import {
    AgentRunByIdData,
    AgentRunsData,
    AgentRunTranscriptData,
    GqlAgentRun,
    agentRunByIdQuery,
    agentRunsQuery,
    agentRunTranscriptQuery,
} from "../operations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printTable } from "../output.js"
import { resolveAccount } from "../resolve.js"

const pollIntervalMs = 5_000
const defaultTailTimeoutMinutes = 60

/** Matches the backend watchdog: a RUNNING run with no heartbeat this long is stalled. */
const stallAfterMs = 6 * 60_000

export function registerRunsCommands(program: Command): void {
    const runs = program
        .command("runs")
        .description("Observe agent runs (setup builds and workspace chat turns)")

    runs.command("list", { isDefault: true })
        .description("List recent agent runs for the active organization")
        .option("--project <projectId>", "Only runs for this project")
        .option("--kind <kind>", "setup or chat")
        .option("--status <status>", "running, completed, failed, or canceled")
        .option("--live", "Only RUNNING runs, refreshed every few seconds until none remain")
        .option("--limit <count>", "How many runs to fetch", "25")
        .action(
            async (options: {
                project?: string
                kind?: string
                status?: string
                live?: boolean
                limit: string
            }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const account = await resolveAccount()
                const fetchRuns = async (): Promise<GqlAgentRun[]> => {
                    const data = await graphqlRequest<AgentRunsData>(agentRunsQuery, {
                        input: {
                            accountId: account.id,
                            connection: {
                                pagination: { first: Number(options.limit) },
                                sort: [{ fieldName: "startedAt", direction: "desc" }],
                            },
                            filters: {
                                projectId: options.project ?? null,
                                kind: parseKind(options.kind),
                                status: options.live ? "RUNNING" : parseStatus(options.status),
                                startedAfter: null,
                            },
                        },
                    })
                    return data.agentRuns.nodes
                }

                if (!options.live) {
                    const nodes = await fetchRuns()
                    if (json) {
                        printJson(nodes)
                    } else {
                        printRunsTable(nodes)
                    }
                    return
                }

                // Live mode: keep re-printing the RUNNING set until it drains.
                for (;;) {
                    const nodes = await fetchRuns()
                    if (json) {
                        printJson(nodes)
                    } else {
                        printDiagnostic(`— ${new Date().toISOString()} —`)
                        printRunsTable(nodes)
                    }
                    if (nodes.length === 0) {
                        printDiagnostic("No running agent runs.")
                        return
                    }
                    await sleep(pollIntervalMs)
                }
            },
        )

    runs.command("show <runId>")
        .description("Phase and time-by-activity breakdown for one run")
        .action(async (runId: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const run = await fetchRun(runId)
            if (json) {
                printJson(run)
                return
            }
            printRunSummary(run)
            printPhaseStats(run)
            printTimeBreakdown(run)
            printSteps(run)
        })

    runs.command("doctor <runId>")
        .description(
            "Diagnose a run from its recorded signal: failures, stalls, retry loops, interruptions, and where the time went",
        )
        .action(async (runId: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const run = await fetchRun(runId)
            const findings = diagnoseRun(run)
            if (json) {
                printJson({
                    runId: run.id,
                    kind: run.kind,
                    status: run.status,
                    model: run.model,
                    durationMs: run.durationMs ?? elapsedMs(run),
                    costMicros: run.costMicros,
                    failureReason: run.failureReason,
                    findings,
                })
                return
            }
            printRunSummary(run)
            printLine("")
            printLine(`Findings (${findings.length})`)
            for (const finding of findings) {
                printLine(`  ${glyphForSeverity(finding.severity)} [${finding.code}] ${finding.message}`)
            }
        })

    runs.command("transcript <runId>")
        .description(
            "The run's full saved transcript — every SDK event (tool calls, output, thinking), not the capped step timeline",
        )
        .option("--after <seq>", "Resume after this event seq (exclusive)")
        .option("--head <count>", "Stop after this many events (default: all)")
        .action(async (runId: string, options: { after?: string; head?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const remaining = options.head != null ? Number(options.head) : Infinity
            let afterSeq = options.after != null ? Number(options.after) : undefined
            let printed = 0
            let total = 0
            // Events page by seq; walk until the server has no more.
            for (;;) {
                const data = await graphqlRequest<AgentRunTranscriptData>(
                    agentRunTranscriptQuery,
                    {
                        input: {
                            runId,
                            afterSeq: afterSeq ?? null,
                            limit: Math.min(200, Math.max(1, remaining - printed)),
                        },
                    },
                )
                const page = data.agentRunTranscript
                total = page.totalEvents
                if (page.events.length === 0) {
                    break
                }
                for (const line of page.events) {
                    if (json) {
                        // The raw SDK record, NDJSON passthrough.
                        printLine(line)
                    } else {
                        printLine(renderTranscriptEvent(line))
                    }
                }
                printed += page.events.length
                afterSeq = lastEventSeq(page.events) ?? afterSeq
                if (printed >= remaining || printed >= total || afterSeq === undefined) {
                    break
                }
            }
            if (!json) {
                printDiagnostic(
                    printed === 0
                        ? "The transcript has no events."
                        : `${printed} of ${total} events` +
                              (printed < total
                                  ? ` — continue with: spaceboy runs transcript ${runId} --after ${afterSeq}`
                                  : ""),
                )
            }
        })

    runs.command("tail <runId>")
        .description("Follow a running run's current step until it finishes")
        .option(
            "--timeout <minutes>",
            "How long to follow before giving up",
            String(defaultTailTimeoutMinutes),
        )
        .action(async (runId: string, options: { timeout: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const deadline = Date.now() + Number(options.timeout) * 60_000
            let lastLabel: string | null = null
            for (;;) {
                const run = await fetchRun(runId)
                if (run.status !== "RUNNING") {
                    if (json) {
                        printJson(run)
                    } else {
                        printRunSummary(run)
                        printTimeBreakdown(run)
                    }
                    if (run.status === "FAILED") {
                        throw new CliError(
                            run.failureReason ?? "The agent run failed.",
                            EXIT_FAILURE,
                        )
                    }
                    return
                }
                const label = run.currentLabel ?? "(working)"
                if (label !== lastLabel) {
                    printDiagnostic(`[${formatRunDuration(elapsedMs(run))}] ${label}`)
                    lastLabel = label
                }
                if (isStalled(run)) {
                    printDiagnostic(
                        `Warning: no heartbeat since ${formatInstant(run.lastHeartbeatAt)} — the run may be stalled.`,
                    )
                }
                if (Date.now() > deadline) {
                    throw new CliError(
                        `The run is still going after ${options.timeout} minutes. Re-attach with: spaceboy runs tail ${runId}`,
                    )
                }
                await sleep(pollIntervalMs)
            }
        })
}

export interface DoctorFinding {
    severity: "error" | "warning" | "info"
    code: string
    message: string
}

/** How many identical shell commands smell like a retry loop. */
const retryLoopThreshold = 3
/** A silent stretch between steps long enough to be worth pointing at. */
const longGapMs = 3 * 60_000
/** A non-main phase eating this share of the run is worth pointing at. */
const slowPhaseShare = 0.25

/**
 * The manual "read the transcript and figure out what the agent fought"
 * loop, over the signal the API already records. Heuristics only — the
 * full transcript is not exposed yet — but
 * failures, stalls, retry loops, pod replacements, silent gaps, and
 * lopsided time budgets cover the common environment-issue shapes.
 */
export function diagnoseRun(run: GqlAgentRun): DoctorFinding[] {
    const findings: DoctorFinding[] = []
    if (run.status === "FAILED") {
        findings.push({
            severity: "error",
            code: "run-failed",
            message: run.failureReason ?? "The run failed without a recorded reason.",
        })
    }
    if (run.status === "CANCELED") {
        findings.push({
            severity: "info",
            code: "canceled",
            message: "The run was canceled before it finished.",
        })
    }
    if (run.interrupted) {
        findings.push({
            severity: "warning",
            code: "pod-replaced",
            message:
                "The run died with its infrastructure (pod replaced), not on its own work.",
        })
    }
    if (isStalled(run)) {
        findings.push({
            severity: "error",
            code: "stalled",
            message: `No heartbeat since ${formatInstant(run.lastHeartbeatAt)} — the run looks stalled.`,
        })
    }

    const shellCounts = new Map<string, number>()
    for (const step of run.steps ?? []) {
        if (step.kind === "shell" && step.detail) {
            shellCounts.set(step.detail, (shellCounts.get(step.detail) ?? 0) + 1)
        }
    }
    for (const [command, count] of shellCounts) {
        if (count >= retryLoopThreshold) {
            findings.push({
                severity: "warning",
                code: "repeated-command",
                message:
                    `Ran ${count} times: ${truncate(command, 80)} — ` +
                    "a retry loop usually means the environment fought back.",
            })
        }
    }

    const timedSteps = (run.steps ?? []).filter((step) => step.elapsedMs != null)
    for (let index = 1; index < timedSteps.length; index++) {
        const previous = timedSteps[index - 1]!
        const current = timedSteps[index]!
        const gap = current.elapsedMs! - previous.elapsedMs!
        if (gap >= longGapMs) {
            findings.push({
                severity: "info",
                code: "long-gap",
                message:
                    `${formatRunDuration(gap)} of silence after "${previous.label}" ` +
                    `(${formatRunDuration(previous.elapsedMs!)} in) — a long model turn or hidden work.`,
            })
        }
    }

    const totalMs = run.durationMs ?? elapsedMs(run)
    if (run.phaseStats && totalMs > 0) {
        let stats: Record<string, unknown> = {}
        try {
            stats = JSON.parse(run.phaseStats) as Record<string, unknown>
        } catch {
            // Unreadable phase stats just contribute no findings.
        }
        for (const [key, value] of Object.entries(stats)) {
            if (
                key !== "mainAgentMs" &&
                key.endsWith("Ms") &&
                typeof value === "number" &&
                value >= totalMs * slowPhaseShare
            ) {
                findings.push({
                    severity: "info",
                    code: "slow-phase",
                    message: `${key.replace(/Ms$/, "")} took ${formatRunDuration(value)} — ${Math.round(
                        (value / totalMs) * 100,
                    )}% of the run.`,
                })
            }
        }
    }

    const commandsMs = run.timeBreakdown?.commandsMs ?? 0
    if (totalMs > 0 && commandsMs > totalMs * 0.5) {
        findings.push({
            severity: "info",
            code: "command-heavy",
            message:
                `Shell commands consumed ${Math.round((commandsMs / totalMs) * 100)}% of the run ` +
                `(${formatRunDuration(commandsMs)}) — often environment setup or slow checks.`,
        })
    }

    if (findings.length === 0) {
        findings.push({
            severity: "info",
            code: "healthy",
            message:
                "Nothing suspicious: no failure, stall, retry loop, or interruption in the recorded signal.",
        })
    }
    return findings
}

function glyphForSeverity(severity: DoctorFinding["severity"]): string {
    return severity === "error" ? "x" : severity === "warning" ? "!" : "-"
}

/**
 * One transcript event as a readable line: seq, event type, and the most
 * text-like thing in the payload. The payload shape is owned by the SDK
 * and varies by event type, so extraction is best-effort — `--json` gives
 * the untouched record.
 */
export function renderTranscriptEvent(line: string): string {
    let event: { seq?: unknown; eventType?: unknown; payload?: unknown }
    try {
        event = JSON.parse(line) as typeof event
    } catch {
        return line
    }
    const seq = typeof event.seq === "number" ? String(event.seq) : "?"
    const eventType = typeof event.eventType === "string" ? event.eventType : "event"
    const summary = summarizePayload(event.payload)
    return `${seq.padStart(6)}  ${eventType.padEnd(20)}  ${summary}`
}

function summarizePayload(payload: unknown): string {
    const text = firstText(payload, 0)
    if (text !== undefined) {
        return truncate(text.replaceAll("\n", " "), 160)
    }
    if (payload == null) {
        return ""
    }
    return truncate(JSON.stringify(payload).replaceAll("\n", " "), 160)
}

/** Depth-limited search for the first meaningful string in an SDK payload. */
function firstText(value: unknown, depth: number): string | undefined {
    if (depth > 3 || value == null) {
        return undefined
    }
    if (typeof value === "string") {
        return value.trim().length > 0 ? value : undefined
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = firstText(item, depth + 1)
            if (found !== undefined) {
                return found
            }
        }
        return undefined
    }
    if (typeof value === "object") {
        const record = value as Record<string, unknown>
        // Prefer the fields SDK events actually carry text in.
        for (const key of ["text", "command", "message", "content", "name", "label"]) {
            if (key in record) {
                const found = firstText(record[key], depth + 1)
                if (found !== undefined) {
                    return found
                }
            }
        }
    }
    return undefined
}

function lastEventSeq(events: string[]): number | undefined {
    const last = events[events.length - 1]
    if (last === undefined) {
        return undefined
    }
    try {
        const parsed = JSON.parse(last) as { seq?: unknown }
        return typeof parsed.seq === "number" ? parsed.seq : undefined
    } catch {
        return undefined
    }
}

async function fetchRun(runId: string): Promise<GqlAgentRun> {
    const data = await graphqlRequest<AgentRunByIdData>(agentRunByIdQuery, {
        input: { runId },
    })
    return data.agentRunById
}

function printRunsTable(nodes: GqlAgentRun[]): void {
    if (nodes.length === 0) {
        printLine("No agent runs found.")
        return
    }
    printTable(
        ["ID", "STARTED", "KIND", "STATUS", "DURATION", "MODEL", "COST", "CURRENT/LAST STEP"],
        nodes.map((run) => [
            run.id,
            formatInstant(run.startedAt),
            run.kind,
            run.status === "RUNNING" && isStalled(run) ? "RUNNING (stalled?)" : run.status,
            formatRunDuration(run.durationMs ?? elapsedMs(run)),
            run.model ?? "-",
            formatCost(run.costMicros),
            truncate(run.currentLabel ?? run.failureReason ?? "-", 60),
        ]),
    )
}

function printRunSummary(run: GqlAgentRun): void {
    const rows: Array<[string, string]> = [
        ["Run", run.id],
        ["Kind", run.kind],
        ["Status", run.status + (run.interrupted ? " (interrupted: pod was replaced)" : "")],
        ["Started", formatInstant(run.startedAt)],
        ["Finished", formatInstant(run.finishedAt)],
        ["Duration", formatRunDuration(run.durationMs ?? elapsedMs(run))],
        ["Model", run.model ?? "-"],
        ["Cost", formatCost(run.costMicros)],
        ["Tokens", formatTokens(run)],
    ]
    if (run.projectId) {
        rows.push(["Project", run.projectId])
    }
    if (run.status === "RUNNING") {
        rows.push(["Heartbeat", formatInstant(run.lastHeartbeatAt)])
        rows.push(["Current step", run.currentLabel ?? "-"])
    }
    if (run.failureReason) {
        rows.push(["Failure", run.failureReason])
    }
    for (const [label, value] of rows) {
        printLine(`${label.padEnd(14)}${value}`)
    }
}

function printPhaseStats(run: GqlAgentRun): void {
    if (!run.phaseStats) {
        return
    }
    let stats: Record<string, unknown>
    try {
        stats = JSON.parse(run.phaseStats) as Record<string, unknown>
    } catch {
        return
    }
    const entries = Object.entries(stats).filter(([, value]) => typeof value === "number")
    if (entries.length === 0) {
        return
    }
    printLine("")
    printLine("Phases")
    for (const [key, value] of entries) {
        const numeric = value as number
        const rendered = key.endsWith("Ms") ? formatRunDuration(numeric) : String(numeric)
        printLine(`  ${key.padEnd(24)}${rendered}`)
    }
}

function printTimeBreakdown(run: GqlAgentRun): void {
    const breakdown = run.timeBreakdown
    if (!breakdown) {
        return
    }
    const categories: Array<[string, number | null]> = [
        ["Reading", breakdown.readingMs],
        ["Editing", breakdown.editingMs],
        ["Searching", breakdown.searchingMs],
        ["Commands", breakdown.commandsMs],
        ["Images", breakdown.imageMs],
        ["Other", breakdown.otherMs],
    ]
    const nonZero = categories.filter(([, ms]) => (ms ?? 0) > 0)
    if (nonZero.length === 0) {
        return
    }
    printLine("")
    printLine("Time by activity")
    for (const [label, ms] of nonZero) {
        printLine(`  ${label.padEnd(24)}${formatRunDuration(ms ?? 0)}`)
    }
}

function printSteps(run: GqlAgentRun): void {
    const steps = run.steps ?? []
    if (steps.length === 0) {
        return
    }
    printLine("")
    printLine(`Steps (${steps.length})`)
    for (const step of steps) {
        const at = step.elapsedMs != null ? formatRunDuration(step.elapsedMs) : "-"
        const took = step.durationMs != null ? ` (${formatRunDuration(step.durationMs)})` : ""
        // The command line for shell steps: what actually ran, not just
        // "Running commands…" — the first thing to read when a run fought
        // its environment.
        const detail = step.detail ? `  $ ${truncate(step.detail, 100)}` : ""
        printLine(`  ${at.padStart(8)}  ${step.label}${took}${detail}`)
    }
}

function parseKind(value: string | undefined): "SETUP" | "CHAT" | null {
    if (value == null) {
        return null
    }
    const kind = value.toUpperCase()
    if (kind !== "SETUP" && kind !== "CHAT") {
        throw new CliError(`Unknown run kind "${value}". Use setup or chat.`)
    }
    return kind
}

function parseStatus(
    value: string | undefined,
): "RUNNING" | "COMPLETED" | "FAILED" | "CANCELED" | null {
    if (value == null) {
        return null
    }
    const status = value.toUpperCase()
    if (
        status !== "RUNNING" &&
        status !== "COMPLETED" &&
        status !== "FAILED" &&
        status !== "CANCELED"
    ) {
        throw new CliError(
            `Unknown run status "${value}". Use running, completed, failed, or canceled.`,
        )
    }
    return status
}

function elapsedMs(run: GqlAgentRun): number {
    const end = run.finishedAt ? Date.parse(run.finishedAt) : Date.now()
    return Math.max(0, end - Date.parse(run.startedAt))
}

function isStalled(run: GqlAgentRun): boolean {
    if (run.status !== "RUNNING") {
        return false
    }
    const lastSignal = run.lastHeartbeatAt ?? run.startedAt
    return Date.now() - Date.parse(lastSignal) > stallAfterMs
}

function formatRunDuration(ms: number): string {
    const totalSeconds = Math.round(ms / 1000)
    if (totalSeconds < 60) {
        return `${totalSeconds}s`
    }
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    if (minutes < 60) {
        return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
    }
    const hours = Math.floor(minutes / 60)
    return `${hours}h ${minutes % 60}m`
}

function formatCost(costMicros: number | null): string {
    if (costMicros == null || costMicros <= 0) {
        return "-"
    }
    return `$${(costMicros / 1_000_000).toFixed(costMicros >= 1_000_000 ? 2 : 4)}`
}

function formatTokens(run: GqlAgentRun): string {
    const usage = run.tokenUsage
    if (!usage) {
        return "-"
    }
    const total =
        (usage.inputTokens ?? 0) +
        (usage.outputTokens ?? 0) +
        (usage.cacheReadTokens ?? 0) +
        (usage.cacheWriteTokens ?? 0)
    if (total <= 0) {
        return "-"
    }
    return total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total)
}

function truncate(text: string, maxLength: number): string {
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
