import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE } from "../errors.js"
import { CicdHealthData, GqlCicdHealth, cicdHealthQuery } from "../operations.js"
import { printJson, printLine } from "../output.js"
import { projectOptionDescription, requireProjectId } from "../projectLink.js"

const statusGlyphs: Record<string, string> = {
    HEALTHY: "✓",
    ATTENTION: "!",
    FAILING: "✗",
    NO_DATA: "·",
}

const statusLabels: Record<string, string> = {
    HEALTHY: "healthy",
    ATTENTION: "attention",
    FAILING: "failing",
    NO_DATA: "no data",
}

export function registerCicdCommands(program: Command): void {
    program
        .command("cicd")
        .description(
            "CI/CD health snapshot: repo CI verdicts, deploys, mobile builds, migration drift, git freshness",
        )
        .option("--project <projectId>", projectOptionDescription)
        .option(
            "--fail-on <grade>",
            "Exit non-zero when the overall grade is at or worse than: attention or failing",
        )
        .action(async (options: { project?: string; failOn?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<CicdHealthData>(cicdHealthQuery, {
                input: { projectId: requireProjectId(options.project) },
            })
            const health = data.cicdHealth
            if (json) {
                printJson(health)
            } else {
                printHealth(health)
            }
            // CI gate: `spaceboy cicd --fail-on failing` exits 1 on a failing
            // grade, so scripts can block on repo health.
            if (options.failOn) {
                const gate = options.failOn.toUpperCase()
                if (gate !== "ATTENTION" && gate !== "FAILING") {
                    throw new CliError(`Unknown --fail-on grade "${options.failOn}". Use attention or failing.`)
                }
                const tripped =
                    health.overall === "FAILING" ||
                    (gate === "ATTENTION" && health.overall === "ATTENTION")
                if (tripped) {
                    throw new CliError(
                        `CI/CD health is ${statusLabels[health.overall]} (gate: ${options.failOn}).`,
                        EXIT_FAILURE,
                    )
                }
            }
        })
}

function printHealth(health: GqlCicdHealth): void {
    printLine(
        `Overall: ${statusGlyphs[health.overall] ?? "?"} ${statusLabels[health.overall] ?? health.overall}` +
            `   (as of ${new Date(health.generatedAt).toLocaleString()})`,
    )
    for (const group of health.groups) {
        printLine("")
        printLine(`${group.title} — ${statusLabels[group.status] ?? group.status}`)
        for (const check of group.checks) {
            const glyph = statusGlyphs[check.status] ?? "?"
            printLine(`  ${glyph} ${check.label}: ${check.detail}`)
            if (check.url && check.status !== "HEALTHY") {
                printLine(`      ${check.url}`)
            }
        }
    }
}
