import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import { printDiagnostic, printJson, printLine, printTable } from "../output.js"

export interface AgentFunnelCount {
    day: string
    metric: string
    segment: string
    count: number
}

interface AdminAgentFunnelData {
    adminAgentFunnel: { days: number; counts: AgentFunnelCount[] }
}

const adminAgentFunnelQuery = `
    query AdminAgentFunnel($input: AdminAgentFunnelInput) {
        adminAgentFunnel(input: $input) {
            days
            counts { day metric segment count }
        }
    }
`

/** The table's columns: a heading and which counts it sums. */
const columns: Array<{ heading: string; matches: (count: AgentFunnelCount) => boolean }> = [
    { heading: "llms agent", matches: docFetch("llms", ["agent"]) },
    { heading: "llms ai-crawl", matches: docFetch("llms", ["ai_crawler"]) },
    { heading: "llms browser", matches: docFetch("llms", ["browser"]) },
    { heading: "llms bot/other", matches: docFetch("llms", ["bot", "other"]) },
    { heading: "docs agent", matches: docFetch("agent-docs", ["agent"]) },
    { heading: "docs other", matches: docFetch("agent-docs", ["ai_crawler", "browser", "bot", "other"]) },
    { heading: "install.sh", matches: docFetch("install-script", ["agent", "ai_crawler", "browser", "bot", "other"]) },
    { heading: "start new", matches: segment("CLI_START", "new") },
    { heading: "start again", matches: segment("CLI_START", "returning") },
    { heading: "proj agent-1st", matches: segment("CLI_PROJECT", "agent_first") },
    { heading: "proj after-web", matches: segment("CLI_PROJECT", "after_console") },
    { heading: "proj internal", matches: segment("CLI_PROJECT", "internal") },
]

/** "llms" covers llms.txt and llms-full.txt. */
function docFetch(subject: string, classes: string[]): (count: AgentFunnelCount) => boolean {
    return (count) => {
        if (count.metric !== "DOC_FETCH") {
            return false
        }
        const [countSubject = "", countClass = ""] = count.segment.split(":")
        const subjectMatches = subject === "llms" ? countSubject.startsWith("llms") : countSubject === subject
        return subjectMatches && classes.includes(countClass)
    }
}

function segment(metric: string, name: string): (count: AgentFunnelCount) => boolean {
    return (count) => count.metric === metric && count.segment === name
}

/** One row per UTC day (oldest first, every day shown) plus a total row. */
export function agentFunnelTable(counts: AgentFunnelCount[], days: number, today: Date = new Date()): string[][] {
    const dayKeys: string[] = []
    for (let back = days - 1; back >= 0; back--) {
        dayKeys.push(new Date(today.getTime() - back * 86_400_000).toISOString().slice(0, 10))
    }
    const sum = (filter: (count: AgentFunnelCount) => boolean): number =>
        counts.filter(filter).reduce((total, count) => total + count.count, 0)
    const rows = dayKeys.map((day) => [
        day,
        ...columns.map((column) => String(sum((count) => count.day === day && column.matches(count)))),
    ])
    rows.push(["total", ...columns.map((column) => String(sum((count) => dayKeys.includes(count.day) && column.matches(count))))])
    return rows
}

export function registerAdminCommands(program: Command): void {
    // Platform operators only (the API refuses everyone else); kept out of
    // --help so agents building apps never reach for it.
    const admin = program.command("admin", { hidden: true }).description("Platform operator tools (platform admins only)")

    admin
        .command("funnel")
        .description(
            "The agent-marketing funnel per UTC day: llms.txt and agent-docs fetches by user-agent class, CLI starts, and projects created through the CLI",
        )
        .option("--days <n>", "Days back, today included (1-90)", "14")
        .action(async (options: { days: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const days = Number(options.days)
            if (!Number.isInteger(days) || days < 1 || days > 90) {
                throw new CliError("--days must be a whole number from 1 to 90.", EXIT_USAGE)
            }
            const data = await graphqlRequest<AdminAgentFunnelData>(adminAgentFunnelQuery, { input: { days } })
            if (json) {
                printJson(data.adminAgentFunnel)
                return
            }
            printTable(["day", ...columns.map((column) => column.heading)], agentFunnelTable(data.adminAgentFunnel.counts, data.adminAgentFunnel.days))
            printLine("")
            printLine(
                "llms = /llms.txt + /llms-full.txt; docs = /docs/agents/...; agent = coding agents, LLM fetchers and CLI HTTP clients. " +
                    "start new = no API key on that machine yet. proj agent-1st = created through the CLI with no console use in the org before its first CLI login.",
            )
            if (!data.adminAgentFunnel.counts.some((count) => count.metric === "DOC_FETCH")) {
                printDiagnostic(
                    "No docs fetches counted in this range. They come from Firebase Hosting's request logs: check that the site's Cloud Logging integration is on.",
                )
            }
        })
}
