import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import {
    AgentActionCatalogData,
    AgentReadToolsData,
    AgentWriteToolsData,
    GqlAgentActionCatalogEntry,
    ProposeChatAgentActionData,
    RunAgentReadToolData,
    RunAgentWriteToolData,
    agentActionCatalogQuery,
    agentReadToolsQuery,
    agentWriteToolsQuery,
    proposeChatAgentActionMutation,
    runAgentReadToolQuery,
    runAgentWriteToolMutation,
} from "../operations.js"
import { printJson, printLine, printTable } from "../output.js"
import { newIdempotencyKey } from "../resolve.js"

/**
 * The platform action surface for in-pod agents: `actions list/show` is the
 * live documentation of every confirmable platform capability (the same
 * catalog the account agent's propose_* tools derive from), `actions
 * propose` mints a confirmation card into the workspace chat conversation,
 * and `actions read` runs the curated read tools. Proposing never executes:
 * the user's explicit confirm — on a client authenticated as them, never
 * with this key — runs the action. The one deliberate exception is
 * `actions write` (agent-manage Phase 2): TRUSTED managed-content writes
 * that execute immediately through the platform's audited write door and
 * leave a result card with one-tap Undo in the chat.
 */
export function registerActionsCommands(program: Command): void {
    const actions = program
        .command("actions")
        .description(
            "Platform actions beyond the workspace: list what can be proposed, propose a confirmation card into the chat, run curated platform reads, and run trusted managed-content writes",
        )

    actions
        .command("list", { isDefault: true })
        .description("Every proposable platform action (kind, what it does, confirm weight)")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<AgentActionCatalogData>(agentActionCatalogQuery)
            const catalog = [...data.agentActionCatalog].sort((a, b) =>
                a.kind.localeCompare(b.kind),
            )
            if (json) {
                printJson({
                    actions: catalog.map((entry) => ({
                        ...entry,
                        parametersSchema: JSON.parse(entry.parametersSchemaJson) as unknown,
                        parametersSchemaJson: undefined,
                    })),
                })
                return
            }
            printTable(
                ["KIND", "CONFIRM", "DESCRIPTION"],
                catalog.map((entry) => [
                    entry.kind,
                    entry.consequenceClass,
                    firstSentence(entry.description),
                ]),
            )
            printLine("")
            printLine(
                "`spaceboy actions show <kind>` prints an action's full description and argument schema.",
            )
            printLine(
                "`spaceboy actions propose <kind> --args-json '{...}'` shows the user a confirmation card — nothing runs until they confirm.",
            )
        })

    actions
        .command("show")
        .description("One action's full description and JSON argument schema")
        .argument("<kind>", "the action kind (see `spaceboy actions list`)")
        .action(async (kindArgument: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const entry = await catalogEntry(kindArgument)
            const schema = JSON.parse(entry.parametersSchemaJson) as unknown
            if (json) {
                printJson({ ...entry, parametersSchema: schema, parametersSchemaJson: undefined })
                return
            }
            printLine(`${entry.kind} (${entry.consequenceClass})`)
            printLine("")
            printLine(entry.description)
            printLine("")
            printLine("Arguments (JSON schema):")
            printLine(JSON.stringify(schema, null, 2))
        })

    actions
        .command("propose")
        .description(
            "Propose an action as a confirmation card in the workspace chat — the user confirms or declines; nothing runs until they confirm",
        )
        .argument("<kind>", "the action kind (see `spaceboy actions list`)")
        .option("--args-json <json>", "the action's arguments as a JSON object", "{}")
        .option(
            "--conversation <conversationId>",
            "chat conversation to card (defaults to this run's conversation from $REPOBOT_CONVERSATION)",
        )
        .action(async (kindArgument: string, options: { argsJson: string; conversation?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const conversationId = options.conversation ?? process.env["REPOBOT_CONVERSATION"]
            if (!conversationId) {
                throw new CliError(
                    "No chat conversation to anchor the card to. Pass --conversation <conversationId> "
                        + "(inside a Spaceboy workspace run, $REPOBOT_CONVERSATION is set automatically).",
                    EXIT_USAGE,
                )
            }
            const entry = await catalogEntry(kindArgument)
            parseJsonObject(options.argsJson, "--args-json")
            const data = await graphqlRequest<ProposeChatAgentActionData>(
                proposeChatAgentActionMutation,
                {
                    input: {
                        conversationId,
                        kind: entry.kind,
                        argumentsJson: options.argsJson,
                        idempotencyKey: newIdempotencyKey(),
                    },
                },
            )
            const action = data.proposeChatAgentAction
            if (json) {
                printJson({
                    action,
                    note: "A confirmation card was shown to the user. It runs only if they confirm — do not claim the action happened.",
                })
                return
            }
            printLine(`Proposed: ${action.title}`)
            printLine(action.summary)
            if (action.costEstimateUsd !== null && action.costEstimateUsd !== undefined) {
                printLine(`Estimated cost: $${action.costEstimateUsd}`)
            }
            if (action.choices && action.choices.length > 0) {
                printLine("The card offers choices:")
                for (const choice of action.choices) {
                    printLine(`  - ${choice.label}${choice.description ? ` — ${choice.description}` : ""}`)
                }
            }
            printLine("")
            printLine(
                "A confirmation card was shown to the user in the chat. It runs only if they "
                    + "confirm — do not claim the action happened.",
            )
        })

    actions
        .command("read")
        .description(
            "Run one curated platform read tool (no arguments lists the available tools)",
        )
        .argument("[tool]", "the read tool's name")
        .option("--args-json <json>", "the tool's arguments as a JSON object", "{}")
        .action(async (toolArgument: string | undefined, options: { argsJson: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            if (!toolArgument) {
                const data = await graphqlRequest<AgentReadToolsData>(agentReadToolsQuery)
                if (json) {
                    printJson({
                        tools: data.agentReadTools.map((tool) => ({
                            ...tool,
                            parametersSchema: JSON.parse(tool.parametersSchemaJson) as unknown,
                            parametersSchemaJson: undefined,
                        })),
                    })
                    return
                }
                printTable(
                    ["TOOL", "DESCRIPTION"],
                    data.agentReadTools.map((tool) => [tool.name, firstSentence(tool.description)]),
                )
                printLine("")
                printLine("`spaceboy actions read <tool> --args-json '{...}'` runs one.")
                return
            }
            parseJsonObject(options.argsJson, "--args-json")
            const data = await graphqlRequest<RunAgentReadToolData>(runAgentReadToolQuery, {
                input: { toolName: toolArgument, argumentsJson: options.argsJson },
            })
            const result = JSON.parse(data.runAgentReadTool.resultJson) as unknown
            if (json) {
                printJson({ result })
                return
            }
            printLine(JSON.stringify(result, null, 2))
        })

    actions
        .command("write")
        .description(
            "Run one trusted managed-content write tool — executes immediately (no confirmation card) and puts a result card with one-tap Undo in the workspace chat (no arguments lists the available tools)",
        )
        .argument("[tool]", "the write tool's name")
        .option("--args-json <json>", "the tool's arguments as a JSON object", "{}")
        .option(
            "--conversation <conversationId>",
            "chat conversation the result card lands in (defaults to this run's conversation from $REPOBOT_CONVERSATION)",
        )
        .action(async (toolArgument: string | undefined, options: { argsJson: string; conversation?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            if (!toolArgument) {
                const data = await graphqlRequest<AgentWriteToolsData>(agentWriteToolsQuery)
                if (json) {
                    printJson({
                        tools: data.agentWriteTools.map((tool) => ({
                            ...tool,
                            parametersSchema: JSON.parse(tool.parametersSchemaJson) as unknown,
                            parametersSchemaJson: undefined,
                        })),
                    })
                    return
                }
                printTable(
                    ["TOOL", "DESCRIPTION"],
                    data.agentWriteTools.map((tool) => [tool.name, firstSentence(tool.description)]),
                )
                printLine("")
                printLine("`spaceboy actions write <tool> --args-json '{...}'` runs one.")
                printLine(
                    "Writes are TRUSTED: they execute immediately and the user gets a result card with Undo — read current state first and say exactly what you changed.",
                )
                return
            }
            const conversationId = options.conversation ?? process.env["REPOBOT_CONVERSATION"]
            if (!conversationId) {
                throw new CliError(
                    "No chat conversation for the result card. Pass --conversation <conversationId> "
                        + "(inside a Spaceboy workspace run, $REPOBOT_CONVERSATION is set automatically).",
                    EXIT_USAGE,
                )
            }
            parseJsonObject(options.argsJson, "--args-json")
            const data = await graphqlRequest<RunAgentWriteToolData>(runAgentWriteToolMutation, {
                input: {
                    toolName: toolArgument,
                    argumentsJson: options.argsJson,
                    conversationId,
                },
            })
            const result = JSON.parse(data.runAgentWriteTool.resultJson) as unknown
            if (json) {
                printJson({ result })
                return
            }
            printLine(JSON.stringify(result, null, 2))
        })
}

// Names agents guess that don't normalize onto a kind mechanically. The main
// trap: "propose_foundation_plan" (the account agent's old tool name) strips
// to FOUNDATION_PLAN, which is a substring of BOTH START_FOUNDATION_PLAN and
// APPEND_FOUNDATION_PLAN_STEPS — this pin resolves it to the start action
// (appending has its own unambiguous name).
const kindAliases: Record<string, string> = {
    FOUNDATION_PLAN: "START_FOUNDATION_PLAN",
    CREATE_FOUNDATION_PLAN: "START_FOUNDATION_PLAN",
}

/**
 * Resolve an agent-supplied action name onto a catalog kind. Agents reach
 * for tool-style names ("propose_foundation_plan") as often as the catalog's
 * SCREAMING_SNAKE kinds, so this accepts: the exact kind (any case/
 * separators), a propose_-prefixed form, a pinned alias, and — last — a
 * unique substring match. Returns undefined when nothing resolves cleanly.
 * Exported for tests.
 */
export function resolveActionKind(
    kindArgument: string,
    kinds: readonly string[],
): string | undefined {
    const normalized = kindArgument
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
    const stripped = normalized.replace(/^PROPOSE_/, "")
    if (stripped === "") {
        return undefined
    }
    for (const candidate of [normalized, stripped]) {
        if (kinds.includes(candidate)) {
            return candidate
        }
    }
    const alias = kindAliases[stripped]
    if (alias !== undefined && kinds.includes(alias)) {
        return alias
    }
    // A unique substring hit resolves ("relay_task" -> RELAY_WORKSPACE_TASK
    // has no single hit, but "workspace_task" does); an ambiguous one must
    // fail so the agent is told the real names instead of a guess running.
    const matches = kinds.filter((kind) => kind.includes(stripped))
    return matches.length === 1 ? matches[0] : undefined
}

async function catalogEntry(kindArgument: string): Promise<GqlAgentActionCatalogEntry> {
    const data = await graphqlRequest<AgentActionCatalogData>(agentActionCatalogQuery)
    const kinds = data.agentActionCatalog.map((candidate) => candidate.kind)
    const kind = resolveActionKind(kindArgument, kinds)
    const entry =
        kind !== undefined
            ? data.agentActionCatalog.find((candidate) => candidate.kind === kind)
            : undefined
    if (!entry) {
        // The caller is usually an agent: hand it the real names right here
        // instead of a bare failure it can only retry blind.
        throw new CliError(
            `Unknown action kind "${kindArgument}". Available kinds: ${[...kinds]
                .sort()
                .join(", ")}. See \`spaceboy actions list\`.`,
            EXIT_USAGE,
        )
    }
    return entry
}

function parseJsonObject(value: string, flag: string): Record<string, unknown> {
    let parsed: unknown
    try {
        parsed = JSON.parse(value)
    } catch {
        throw new CliError(`${flag} must be valid JSON.`, EXIT_USAGE)
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new CliError(`${flag} must be a JSON object.`, EXIT_USAGE)
    }
    return parsed as Record<string, unknown>
}

/** The description's first sentence, for one-line table rows. */
function firstSentence(description: string): string {
    const match = /^(.*?[.!?])(\s|$)/.exec(description)
    const sentence = match ? match[1]! : description
    return sentence.length > 100 ? `${sentence.slice(0, 97)}...` : sentence
}
