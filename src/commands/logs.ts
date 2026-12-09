import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import {
    DeployedEnvironmentOptions,
    addDeployedEnvironmentOptions,
    resolveDeployedEnvironmentId,
} from "../deployedEnvironment.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import { EnvironmentErrorLogsData, environmentErrorLogsQuery } from "../operations.js"
import { printDiagnostic, printJson, printLine } from "../output.js"

/** The look-back windows the API serves, in hours (24h, 7d, 30d). */
const backendWindowHours = [24, 24 * 7, 24 * 30] as const
const maxSinceMinutes = 30 * 24 * 60
const minutesByUnit: Record<string, number> = { m: 1, h: 60, d: 24 * 60, w: 7 * 24 * 60 }

export interface SinceWindow {
    /** The duration asked for, in minutes. */
    minutes: number
    /** The smallest window the API serves that covers it. */
    windowHours: number
    /** Whether entries older than the duration must be dropped here. */
    filtered: boolean
}

/**
 * `--since` takes an ordinary duration (15m, 1h, 6h, 2d, 1w). The API
 * serves three windows, so the CLI asks for the smallest one that covers
 * the duration and drops older entries itself.
 */
export function parseSince(raw: string): SinceWindow {
    const examples = "a duration such as 15m, 1h, 6h, 24h, 2d, 7d or 30d (minutes, hours, days or weeks; at most 30d)"
    const match = /^(\d+)\s*(m|min|h|d|w)$/.exec(raw.trim().toLowerCase())
    if (!match) {
        throw new CliError(`--since takes ${examples}; got "${raw}". For example: --since 1h`, EXIT_USAGE)
    }
    const minutes = Number(match[1]) * (minutesByUnit[(match[2] ?? "m").charAt(0)] ?? 1)
    if (minutes <= 0) {
        throw new CliError(`--since takes ${examples}; got "${raw}". The nearest valid value is 1m.`, EXIT_USAGE)
    }
    if (minutes > maxSinceMinutes) {
        throw new CliError(
            `--since takes ${examples}; got "${raw}". The nearest valid value is 30d (logs are kept for 30 days).`,
            EXIT_USAGE,
        )
    }
    const windowHours = backendWindowHours.find((hours) => hours * 60 >= minutes) ?? 24 * 30
    return { minutes, windowHours, filtered: windowHours * 60 !== minutes }
}

/**
 * Runtime warnings and errors from a deployed environment's functions, read
 * on demand from the platform's log store (Cloud Logging). The default is
 * WARNING and worse; `--severity info` also shows ordinary lines such as
 * scheduler ticks and requests. The deployer's build logs are not here.
 */
export function registerLogsCommands(program: Command): void {
    addDeployedEnvironmentOptions(
        program
            .command("logs")
            .description(
                "Show runtime logs from a deployed environment's functions (OWNER/ADMIN; warnings and errors by default, --severity info adds ordinary lines)",
            ),
    )
        .option("--since <duration>", "How far back to look: 15m, 1h, 6h, 24h, 2d, 7d ... (at most 30d)", "24h")
        .option("--severity <level>", "Minimum severity: info, warning or error", "warning")
        .option("--search <text>", "Free-text filter across log payloads")
        .option("--page-token <token>", "Continue from a previous page's nextPageToken")
        .action(
            async (
                options: DeployedEnvironmentOptions & {
                    since: string
                    severity: string
                    search?: string
                    pageToken?: string
                },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const since = parseSince(options.since)
                const severity = options.severity.toUpperCase()
                if (severity !== "INFO" && severity !== "WARNING" && severity !== "ERROR") {
                    throw new CliError(`--severity must be info, warning or error (got "${options.severity}").`, EXIT_USAGE)
                }
                const environmentId = await resolveDeployedEnvironmentId(options)
                let data: EnvironmentErrorLogsData
                const input = {
                    environmentId,
                    minSeverity: severity,
                    windowHours: since.windowHours,
                    ...(options.search !== undefined ? { search: options.search } : {}),
                    ...(options.pageToken !== undefined ? { pageToken: options.pageToken } : {}),
                    // The app's plain console lines (no severity of their own).
                    includeConsoleLines: true,
                }
                try {
                    try {
                        data = await graphqlRequest<EnvironmentErrorLogsData>(environmentErrorLogsQuery, { input })
                    } catch (error) {
                        if (!(error instanceof Error && /includeConsoleLines/.test(error.message))) {
                            throw error
                        }
                        // An older API without the field: ask as before.
                        const { includeConsoleLines: _omitted, ...older } = input
                        data = await graphqlRequest<EnvironmentErrorLogsData>(environmentErrorLogsQuery, { input: older })
                    }
                } catch (error) {
                    if (severity === "INFO" && error instanceof Error && /ErrorLogMinSeverity/.test(error.message)) {
                        throw new CliError("This API does not serve info-level logs yet; use --severity warning.", EXIT_USAGE)
                    }
                    throw error
                }
                let payload = data.environmentErrorLogs
                if (since.filtered) {
                    // Newest first: once a page reaches entries older than
                    // the duration, later pages hold nothing newer.
                    const cutoff = Date.now() - since.minutes * 60_000
                    const entries = payload.entries.filter((entry) => !(Date.parse(entry.timestamp) < cutoff))
                    payload = {
                        ...payload,
                        entries,
                        nextPageToken: entries.length < payload.entries.length ? null : payload.nextPageToken,
                    }
                }
                if (json) {
                    printJson({ environmentId, ...payload })
                    return
                }
                if (payload.entries.length === 0) {
                    printDiagnostic(
                        `No ${severity.toLowerCase()}-or-worse entries in the last ${options.since} for ${environmentId}.`,
                    )
                    return
                }
                for (const entry of payload.entries) {
                    printLine(logLine(entry))
                }
                if (payload.nextPageToken) {
                    printDiagnostic(`More entries: add --page-token ${payload.nextPageToken}`)
                }
            },
        )
}

/** One entry as a line; an empty message (an older server) says so instead of printing nothing. */
export function logLine(entry: { timestamp: string; severity: string; serviceName: string; message: string }): string {
    const message = entry.message.trim().length > 0 ? entry.message : "(no message in this log entry)"
    return `${entry.timestamp}  ${entry.severity.padEnd(7)}  ${entry.serviceName}  ${message}`
}
