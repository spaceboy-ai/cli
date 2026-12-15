import { playBanner } from "./artHooks.js"
import { Command, Help } from "commander"
import { renderBanner } from "./banner.js"
import { bold } from "./style.js"
import { registerActionsCommands } from "./commands/actions.js"
import { registerAddCommands } from "./commands/add.js"
import { registerAdminCommands } from "./commands/admin.js"
import { registerAgentCommands } from "./commands/agent.js"
import { registerAppCommands } from "./commands/app.js"
import { registerAskCommands } from "./commands/ask.js"
import { registerAuthCommands } from "./commands/auth.js"
import { registerBillingCommands } from "./commands/billing.js"
import { registerBuildCommands } from "./commands/build.js"
import { registerCicdCommands } from "./commands/cicd.js"
import { registerConnectionsCommands } from "./commands/connections.js"
import { registerRepoCommands, registerStorageCommands } from "./commands/dataExport.js"
import { registerDbCommands } from "./commands/db.js"
import { registerJobsCommands } from "./commands/jobs.js"
import { registerDeployCommands } from "./commands/deploy.js"
import { registerDomainsCommands } from "./commands/domains.js"
import { registerEnvironmentsCommands } from "./commands/environments.js"
import { registerIntegrationsCommands } from "./commands/integrations.js"
import { registerInitCommands } from "./commands/init.js"
import { registerKernelCommands } from "./commands/kernel.js"
import { registerLogsCommands } from "./commands/logs.js"
import { registerMailCommands } from "./commands/mail.js"
import { registerOperatorCommands } from "./commands/operator.js"
import { registerOrgsCommands } from "./commands/orgs.js"
import { registerPlanCommands } from "./commands/plan.js"
import { registerPlatformsCommands } from "./commands/platforms.js"
import { registerPreviewCommands } from "./commands/preview.js"
import { registerUrlCommand } from "./commands/url.js"
import { registerProjectsCommands } from "./commands/projects.js"
import { registerPushCommands } from "./commands/push.js"
import { registerRunsCommands } from "./commands/runs.js"
import { registerSecretsCommands } from "./commands/secrets.js"
import { registerSessionCommands } from "./commands/session.js"
import { registerSetupCommands } from "./commands/setup.js"
import { registerStartCommands } from "./commands/start.js"
import { registerStoreCommands } from "./commands/store.js"
import { registerTasksCommands } from "./commands/tasks.js"
import { registerThemeCommands } from "./commands/theme.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "./errors.js"
import { printFailure, printJson } from "./output.js"
import { CLI_VERSION } from "./version.js"

export function buildProgram(): Command {
    const program = new Command()
    program
        .name("spaceboy")
        .description(
            "Spaceboy: the CLI for agents to build and host full-stack apps (sign-in, Postgres, functions, deploys). " +
                "Non-interactive, --json output, meaningful exit codes. Docs for agents: https://spaceboy.ai/llms.txt",
        )
        .version(CLI_VERSION)
        .option("--json", "Print machine-readable JSON on stdout")
        .configureOutput({
            writeErr: (text) => process.stderr.write(text),
        })
        .exitOverride()

    registerAuthCommands(program)
    registerOrgsCommands(program)
    registerProjectsCommands(program)
    registerSetupCommands(program)
    registerStartCommands(program)
    registerInitCommands(program)
    registerPushCommands(program)
    registerDeployCommands(program)
    registerSecretsCommands(program)
    registerEnvironmentsCommands(program)
    registerLogsCommands(program)
    registerDbCommands(program)
    registerJobsCommands(program)
    registerAddCommands(program)
    registerStorageCommands(program)
    registerRepoCommands(program)
    registerCicdCommands(program)
    registerBuildCommands(program)
    registerPlatformsCommands(program)
    registerStoreCommands(program)
    registerDomainsCommands(program)
    registerMailCommands(program)
    registerThemeCommands(program)
    registerBillingCommands(program)
    registerIntegrationsCommands(program)
    registerConnectionsCommands(program)
    registerSessionCommands(program)
    registerAgentCommands(program)
    registerActionsCommands(program)
    registerAskCommands(program)
    registerTasksCommands(program)
    registerPlanCommands(program)
    registerKernelCommands(program)
    registerRunsCommands(program)
    registerPreviewCommands(program)
    registerUrlCommand(program)
    registerAppCommands(program)
    registerAdminCommands(program)
    registerOperatorCommands(program)
    hideLegacyCommands(program)
    boldHelpTitles(program.commands)
    return program
}

/**
 * Commands of Spaceboy's earlier product (its own building agent, hosted
 * workspaces, themes, the Enterprise unlock). They stay registered and
 * callable, so scripts that use them keep working, but `spaceboy --help`
 * no longer lists them and running one prints a one-line notice on stderr
 * (stdout, and so --json, is untouched).
 */
export const LEGACY_COMMANDS: ReadonlySet<string> = new Set([
    "setup",
    "agent",
    "task",
    "tasks",
    "plan",
    "session",
    "preview",
    "theme",
    "ask",
    "confirm",
    "actions",
    "runs",
])

/** Help section titles ("Usage:", "Options:") in bold; nothing else in help is coloured, and none of it when piped or NO_COLOR. */
const boldTitle = (title: string): string => bold(title)

function boldHelpTitles(commands: readonly Command[]): void {
    for (const command of commands) {
        command.configureHelp({ ...command.configureHelp(), styleTitle: boldTitle })
        boldHelpTitles(command.commands)
    }
}

function hideLegacyCommands(program: Command): void {
    const help = new Help()
    program.configureHelp({
        styleTitle: boldTitle,
        visibleCommands: (command) =>
            help
                .visibleCommands(command)
                .filter((sub) => command !== program || !LEGACY_COMMANDS.has(sub.name())),
    })
    program.hook("preAction", (_root, action) => {
        let top: Command = action
        while (top.parent && top.parent !== program) {
            top = top.parent
        }
        if (LEGACY_COMMANDS.has(top.name())) {
            process.stderr.write(
                `Note: \`spaceboy ${top.name()}\` belongs to Spaceboy's earlier product and is no longer listed in help; it may be removed in a later version. With your own coding agent: spaceboy start, push, deploy (https://spaceboy.ai/llms.txt).\n`,
            )
        }
    })
}

export async function runCli(argv: string[]): Promise<number> {
    // Bare `repobot` greets humans with the banner + quickstart instead of a
    // usage error. Agents always pass a command, so this path stays theirs.
    if (argv.length <= 2) {
        // A person at a wide interactive terminal gets the banner art; every
        // other caller gets the plain banner, byte for byte as before.
        if (!(await playBanner(CLI_VERSION))) {
            process.stdout.write(`${renderBanner(CLI_VERSION)}\n`)
        }
        return 0
    }
    // The global flag, read from argv directly: a usage error can abort
    // parsing before commander records options, and failed commands must
    // still honor the --json contract (one JSON value on stdout).
    const wantsJson = argv.includes("--json")
    const program = buildProgram()
    const commandNames = program.commands.flatMap((command) => [command.name(), ...command.aliases()])
    // A capability check for installers and agents: the version and the
    // top-level commands this build has, as one JSON object.
    if (wantsJson && (argv.includes("--version") || argv.includes("-V"))) {
        printJson({ version: CLI_VERSION, commands: commandNames.filter((name) => name !== "help").sort() })
        return 0
    }
    // An unknown command must fail, even with --help after it: commander
    // would print the root help and exit 0, so a script probing
    // `spaceboy init --help` could not tell the command is missing.
    const first = argv.slice(2).find((arg) => !arg.startsWith("-"))
    const onlyFlagsBefore = argv.slice(2, argv.indexOf(first ?? "")).every((arg) => arg === "--json")
    if (first !== undefined && onlyFlagsBefore && !commandNames.includes(first) && first !== "help") {
        const message = `Unknown command "${first}". Run \`spaceboy --help\` for the list (this is version ${CLI_VERSION}).`
        printFailure(`Error: ${message}`)
        emitJsonError(wantsJson, message, EXIT_USAGE)
        return EXIT_USAGE
    }
    try {
        await program.parseAsync(argv)
        return 0
    } catch (error) {
        if (error instanceof CliError) {
            printFailure(`Error: ${error.message}`)
            emitJsonError(wantsJson, error.message, error.exitCode, error.apiCode, error.action, error.details)
            return error.exitCode
        }
        // Commander throws CommanderError because of exitOverride (e.g. --help).
        if (isCommanderError(error)) {
            if (error.exitCode === 0) {
                return 0
            }
            emitJsonError(wantsJson, commanderMessage(error), EXIT_USAGE)
            return EXIT_USAGE
        }
        const message = error instanceof Error ? error.message : String(error)
        printFailure(`Error: ${message}`)
        emitJsonError(wantsJson, message, EXIT_FAILURE)
        return 1
    }
}

/**
 * Failures in --json mode print a structured error object on stdout, so
 * agents read code + remediation from JSON instead of parsing stderr prose.
 * Human diagnostics still go to stderr either way.
 */
function emitJsonError(
    wantsJson: boolean,
    message: string,
    exitCode: number,
    apiCode?: string,
    action?: CliError["action"],
    details?: unknown,
): void {
    if (!wantsJson) {
        return
    }
    printJson({
        error: {
            message,
            exitCode,
            ...(apiCode !== undefined ? { code: apiCode } : {}),
            ...(action !== undefined ? { action } : {}),
            ...(details !== undefined ? { details } : {}),
        },
    })
}

function commanderMessage(error: { exitCode: number }): string {
    const message = (error as { message?: unknown }).message
    return typeof message === "string" ? message : "Usage error."
}

function isCommanderError(error: unknown): error is { exitCode: number } {
    return (
        typeof error === "object" &&
        error !== null &&
        "exitCode" in error &&
        typeof (error as { exitCode: unknown }).exitCode === "number"
    )
}
