import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Command } from "commander"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import { printJson, printLine } from "../output.js"

/** The project's generators: kernel-owned, so they always match the code they edit. */
export const SCAFFOLD_SCRIPT = join("scripts", "scaffold", "add.mjs")

interface ScaffoldFile {
    path: string
    change: "created" | "edited" | "unchanged"
}

interface ScaffoldResult {
    ok: true
    kind: string
    name: string
    dryRun: boolean
    changed: boolean
    files: ScaffoldFile[]
    summary: Record<string, unknown>
    next: string[]
    usage?: string
    notes: string[]
}

interface ScaffoldFailure {
    ok: false
    error: { message: string; exitCode: number }
}

/**
 * The project root holding the generators, from `dir` upwards. A starter
 * project too old to have them gets the way to bring them in.
 */
export function findScaffoldRoot(dir: string = process.cwd()): string {
    let starter: string | undefined
    for (let current = resolve(dir); ; current = dirname(current)) {
        if (existsSync(join(current, SCAFFOLD_SCRIPT))) {
            return current
        }
        if (starter === undefined && existsSync(join(current, "kernel-contract.json"))) {
            starter = current
        }
        if (dirname(current) === current) {
            break
        }
    }
    if (starter !== undefined) {
        throw new CliError(
            `This project's starter predates \`spaceboy add\` (${starter} has no ${SCAFFOLD_SCRIPT}). ` +
                "Bring the starter's new files in with `spaceboy kernel refresh <projectId>`, then `git pull`, and run this again.",
            EXIT_FAILURE,
            "SCAFFOLD_UNAVAILABLE",
            { kind: "run_command", value: "spaceboy kernel refresh <projectId>" },
        )
    }
    throw new CliError(
        "Run this inside a Spaceboy project: a folder made by `spaceboy start` (no starter project found here or above).",
        EXIT_USAGE,
        "NOT_A_PROJECT",
    )
}

/** Runs the project's generator with `args` and returns its JSON result. */
export function runScaffold(args: string[], dir: string = process.cwd()): ScaffoldResult {
    const root = findScaffoldRoot(dir)
    const result = spawnSync(process.execPath, [join(root, SCAFFOLD_SCRIPT), ...args, "--json"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
    })
    let parsed: ScaffoldResult | ScaffoldFailure | undefined
    try {
        parsed = JSON.parse(result.stdout) as ScaffoldResult | ScaffoldFailure
    } catch {
        parsed = undefined
    }
    if (parsed === undefined) {
        const detail = (result.stderr || result.stdout || result.error?.message || "").trim()
        throw new CliError(`${SCAFFOLD_SCRIPT} failed (exit ${result.status ?? "signal"}): ${detail}`, EXIT_FAILURE, "SCAFFOLD_FAILED")
    }
    if (!parsed.ok) {
        throw new CliError(parsed.error.message, parsed.error.exitCode === 2 ? EXIT_USAGE : EXIT_FAILURE, "SCAFFOLD_REFUSED")
    }
    return parsed
}

function printResult(result: ScaffoldResult): void {
    const width = result.dryRun ? 18 : 10
    for (const file of result.files) {
        printLine(`  ${((result.dryRun ? "would be " : "") + file.change).padEnd(width)} ${file.path}`)
    }
    if (!result.changed) {
        printLine("Nothing to change: it is all there already.")
    }
    for (const note of result.notes) {
        printLine(`Note: ${note}`)
    }
    if (result.usage !== undefined) {
        printLine(result.usage)
    }
    printLine(`Next: ${result.next.join("\n      ")}`)
}

const collect = (value: string, previous: string[] | undefined): string[] => [...(previous ?? []), value]

/** Flags for the generator: commander's camelCase options back to --kebab-case. */
function flagsOf(options: Record<string, unknown>): string[] {
    const flags: string[] = []
    for (const [key, value] of Object.entries(options)) {
        const flag = `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
        if (value === true) {
            flags.push(flag)
        } else if (Array.isArray(value)) {
            for (const item of value) flags.push(flag, String(item))
        } else if (typeof value === "string") {
            flags.push(flag, value)
        }
    }
    return flags
}

/**
 * `spaceboy add`: wire a table, job, endpoint, variable or migration into
 * the project in the current folder, exactly as its starter expects. The
 * work is done by the project's own kernel-owned generators
 * (scripts/scaffold/add.mjs), so the edits always match the starter version
 * the project is on; this command finds them and reports what they did.
 */
export function registerAddCommands(program: Command): void {
    const add = program
        .command("add")
        .description(
            "Wire a table, scheduled job, HTTP endpoint, environment variable or migration into this project exactly as its starter expects: " +
                "prints the files changed and the next command; running it again changes nothing",
        )

    const action =
        (kind: string) =>
        (name: string, options: Record<string, unknown>): void => {
            const json = program.opts<{ json?: boolean }>().json === true
            const result = runScaffold([kind, name, ...flagsOf(options)])
            if (json) {
                printJson(result)
            } else {
                printResult(result)
            }
        }

    add.command("table")
        .description(
            "A table: the SQL migration (validly named), its Drizzle mirror in src/Data/<Domain>/, the domain's database module and the row-id prefix in TablePrefix.ts",
        )
        .argument("<name>", "snake_case table name, e.g. traffic_days")
        .option(
            "--columns <spec>",
            'Columns as name:type, comma-separated: "repo:text, day:date, views:integer=0, note:text?". Types: text, integer, bigint, boolean, numeric, double, date, timestamptz, jsonb; ? = nullable; = default (a number, true/false, now)',
        )
        .option("--unique <columns>", "A unique constraint over these columns, e.g. repo,day (repeatable)", collect)
        .option("--index <columns>", "An index over these columns, e.g. day (repeatable)", collect)
        .option("--domain <Domain>", "The PascalCase domain it belongs to (default: from the table name)")
        .option("--entity <Entity>", "The row type's name (default: the table name in the singular)")
        .option("--prefix <prefix>", "The row-id prefix (default: four letters from the name)")
        .option("--dry-run", "Report the files it would write; write nothing")
        .addHelpText(
            "after",
            '\nExample:\n  spaceboy add table traffic_days --columns "repo:text, day:date, views:integer=0" --unique repo,day --domain Traffic',
        )
        .action(action("table"))

    add.command("job")
        .description(
            "A scheduled job: a handler in src/Services/<Domain>/, its entry in src/Jobs/JobsRegistry.ts and the JOBS capability in repobot.deploy.json",
        )
        .argument("<name>", "kebab-case job name, e.g. fetch-traffic")
        .option("--every <interval>", "5m, 10m, 15m, 30m, 1h, 2h, 6h, 12h, 1d or 7d (UTC)")
        .option("--at <time>", "HH:MM (UTC) for 1d and 7d; :MM for hourly")
        .option("--cron <expression>", 'A 5-field UTC cron expression instead of --every, e.g. "0 3 * * *"')
        .option("--domain <Domain>", "The PascalCase domain whose work it does (default: from the job name)")
        .option("--description <text>", "One line for the registry")
        .option("--dry-run", "Report the files it would write; write nothing")
        .addHelpText(
            "after",
            "\nExample:\n  spaceboy add job fetch-traffic --every 1d --at 03:00 --domain Traffic\n" +
                "After a push, run it at once: spaceboy jobs run fetch-traffic --environment development",
        )
        .action(action("job"))

    add.command("endpoint")
        .description(
            "A public HTTP function (<name>__request__api): its Express handler in src/CloudFunctions/ with a /health route, and its export in src/index.ts",
        )
        .argument("<name>", "lowercase snake_case, at most 16 characters, e.g. traffic")
        .option("--path <route>", "Also serve it on the app's own site at this path (repobot.deploy.json documentRoutes), e.g. /api/**")
        .option("--dry-run", "Report the files it would write; write nothing")
        .addHelpText("after", '\nExample:\n  spaceboy add endpoint traffic --path "/api/**"')
        .action(action("endpoint"))

    add.command("env")
        .description("An environment variable the app reads: its entry in env.manifest.json")
        .argument("<NAME>", "UPPER_SNAKE_CASE, e.g. GITHUB_TOKEN")
        .option("--secret", "A key or password: server only, never committed (set it with `spaceboy secrets set`)")
        .option("--public", "A value safe to show")
        .option("--value <value>", "With --public: the local default written to .env.local")
        .option("--description <text>", "What it is for")
        .option("--dry-run", "Report the files it would write; write nothing")
        .addHelpText("after", "\nExample:\n  spaceboy add env GITHUB_TOKEN --secret")
        .action(action("env"))

    add.command("migration")
        .description("An empty SQL migration named <UTC timestamp>__<description>.sql, after every existing one")
        .argument("<description>", "lowercase words joined by underscores, e.g. add_traffic_notes")
        .option("--dry-run", "Report the file it would write; write nothing")
        .addHelpText("after", "\nExample:\n  spaceboy add migration add_traffic_notes")
        .action(action("migration"))
}
