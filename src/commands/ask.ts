import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    AccountAgentMessagesData,
    GqlAccountAgentProposedAction,
    GqlAccountMessage,
    ResolveAccountAgentActionData,
    ResolveChatAgentActionData,
    SendAccountAgentMessageData,
    accountAgentMessagesQuery,
    resolveAccountAgentActionMutation,
    resolveChatAgentActionMutation,
    sendAccountAgentMessageMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printLine } from "../output.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

const pollIntervalMs = 2_000
const defaultTimeoutMinutes = 5

export function registerAskCommands(program: Command): void {
    program
        .command("ask <question>")
        .description(
            "Ask the read-only account agent about your org (projects, deploys, CI, usage, runs)",
        )
        .option("--conversation <conversationId>", "Continue an existing conversation")
        .option(
            "--timeout <minutes>",
            "How long to wait for the answer",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (
                question: string,
                options: {
                    conversation?: string
                    timeout: string
                },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const account = await resolveAccount()

                const sent = await graphqlRequest<SendAccountAgentMessageData>(
                    sendAccountAgentMessageMutation,
                    {
                        input: {
                            accountId: account.id,
                            conversationId: options.conversation,
                            text: question,
                            idempotencyKey: newIdempotencyKey(),
                        },
                    },
                )
                const { conversation, assistantMessage } = sent.sendAccountAgentMessage
                if (!json) {
                    printDiagnostic(`Conversation: ${conversation.id}`)
                }

                const finished = await waitForAnswer(
                    conversation.id,
                    assistantMessage.id,
                    Number(options.timeout),
                )
                if (json) {
                    printJson({
                        conversationId: conversation.id,
                        message: finished,
                    })
                } else {
                    if (finished.text.length > 0) {
                        printLine(finished.text)
                    }
                    printUserPrompt(finished)
                    await presentProposedActions(finished)
                }
                if (finished.status === "FAILED") {
                    throw new CliError(
                        finished.error ?? "The account agent run failed.",
                        EXIT_FAILURE,
                    )
                }
                if (finished.status === "CANCELED") {
                    throw new CliError("The account agent run was canceled.", EXIT_FAILURE)
                }
            },
        )

    // One command for both confirmation surfaces: `confirm <actionId>`
    // resolves a workspace chat card (chat action ids are globally unique,
    // so no message anchor is needed), while the original two-argument form
    // `confirm <messageId> <actionId>` keeps resolving account-agent cards.
    program
        .command("confirm <messageIdOrActionId> [actionId]")
        .description(
            "Confirm (or deny) a proposed action — `confirm <actionId>` for workspace chat cards, `confirm <messageId> <actionId>` for account-agent cards",
        )
        .option("--deny", "Deny the action instead of confirming it")
        .option(
            "--choice <choiceId>",
            "Which choice to run, on workspace chat cards that offer choices",
        )
        .action(
            async (
                first: string,
                second: string | undefined,
                options: { deny?: boolean; choice?: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const approve = options.deny !== true
                if (second === undefined) {
                    const data = await graphqlRequest<ResolveChatAgentActionData>(
                        resolveChatAgentActionMutation,
                        { input: { actionId: first, approve, choiceId: options.choice } },
                    )
                    const action = data.resolveChatAgentAction
                    if (json) {
                        printJson({ action })
                    } else {
                        printActionOutcome(action)
                    }
                    if (action.status === "FAILED") {
                        throw new CliError(
                            action.error ?? "The action could not be executed.",
                            EXIT_FAILURE,
                        )
                    }
                    return
                }
                if (options.choice !== undefined) {
                    throw new CliError(
                        "--choice only applies to workspace chat actions: spaceboy confirm <actionId> --choice <choiceId>",
                        EXIT_USAGE,
                    )
                }
                const resolved = await resolveAction(first, second, approve)
                if (json) {
                    printJson({ message: resolved.message, action: resolved.action })
                } else {
                    printActionOutcome(resolved.action)
                }
                if (resolved.action.status === "FAILED") {
                    throw new CliError(
                        resolved.action.error ?? "The action could not be executed.",
                        EXIT_FAILURE,
                    )
                }
            },
        )
}

/**
 * The chat's in-thread wizard in the terminal: a structured question prints
 * as a numbered option list, and the answer is a follow-up
 * `spaceboy ask --conversation <id> "<option>"`.
 */
function printUserPrompt(message: GqlAccountMessage): void {
    const prompt = message.prompt
    if (!prompt) {
        return
    }
    if (prompt.kind === "WIZARD") {
        // The guided setup wizard is a web surface; in the terminal the
        // prompt's question is the hand-off line.
        printLine("")
        printLine(prompt.question)
        return
    }
    printLine("")
    printLine(prompt.allowMultiple ? `${prompt.question} (pick any that apply)` : prompt.question)
    prompt.options.forEach((option, index) => {
        const detail = option.description ? ` — ${option.description}` : ""
        printLine(`  ${index + 1}. ${option.label}${detail}`)
    })
    printLine(
        prompt.allowFreeText
            ? `Answer with: spaceboy ask --conversation ${message.conversationId} "<option or your own answer>"`
            : `Answer with: spaceboy ask --conversation ${message.conversationId} "<option>"`,
    )
}

/**
 * The confirmation protocol in the terminal: each PROPOSED card renders as
 * a block, then an interactive y/N prompt resolves it inline. Outside a TTY
 * the prompt is skipped and the block prints the `spaceboy confirm` command
 * instead — nothing executes without an explicit confirmation.
 */
async function presentProposedActions(message: GqlAccountMessage): Promise<void> {
    // Defensive default: servers predating the confirmation protocol do not
    // return the field.
    const proposed = (message.proposedActions ?? []).filter(
        (action) => action.status === "PROPOSED",
    )
    for (const action of proposed) {
        printLine("")
        printLine(`▶ ${action.title} [${action.consequenceClass}]`)
        printLine(`  ${action.summary}`)
        if (action.costEstimateUsd != null) {
            printLine(`  Estimated cost: $${action.costEstimateUsd.toFixed(2)}`)
        }
        if (!process.stdin.isTTY) {
            printLine(`  To run it: spaceboy confirm ${message.id} ${action.id}`)
            continue
        }
        const answer = (await promptOnce(`  Confirm? [y/N] `)).trim().toLowerCase()
        const approve = answer === "y" || answer === "yes"
        const resolved = await resolveAction(message.id, action.id, approve)
        printActionOutcome(resolved.action)
    }
}

async function resolveAction(
    messageId: string,
    actionId: string,
    approve: boolean,
): Promise<{ message: GqlAccountMessage; action: GqlAccountAgentProposedAction }> {
    const data = await graphqlRequest<ResolveAccountAgentActionData>(
        resolveAccountAgentActionMutation,
        { input: { messageId, actionId, approve } },
    )
    const message = data.resolveAccountAgentAction
    const action = (message.proposedActions ?? []).find((entry) => entry.id === actionId)
    if (!action) {
        throw new CliError("No proposed action found for the given id.")
    }
    return { message, action }
}

function printActionOutcome(
    action: Pick<GqlAccountAgentProposedAction, "status" | "resultSummary" | "error">,
): void {
    if (action.status === "EXECUTED") {
        printLine(`✔ ${action.resultSummary ?? "Done."}`)
    } else if (action.status === "DENIED") {
        printLine("✖ Canceled — nothing was run.")
    } else if (action.status === "FAILED") {
        printLine(`✖ ${action.error ?? "The action could not be executed."}`)
    } else {
        printLine("The action is still awaiting confirmation.")
    }
}

async function promptOnce(question: string): Promise<string> {
    const { createInterface } = await import("node:readline/promises")
    const readline = createInterface({ input: process.stdin, output: process.stderr })
    try {
        return await readline.question(question)
    } finally {
        readline.close()
    }
}

/**
 * Polls the conversation until the assistant message leaves STREAMING,
 * echoing new activity labels (tool calls) to stderr so the wait shows
 * progress instead of silence.
 */
async function waitForAnswer(
    conversationId: string,
    assistantMessageId: string,
    timeoutMinutes: number,
): Promise<GqlAccountMessage> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    let printedActivityCount = 0
    for (;;) {
        const data = await graphqlRequest<AccountAgentMessagesData>(accountAgentMessagesQuery, {
            input: { conversationId },
        })
        const message = data.accountAgentMessages.find(
            (entry) => entry.id === assistantMessageId,
        )
        if (!message) {
            throw new CliError("The assistant message disappeared while waiting.")
        }
        for (const step of message.activity.slice(printedActivityCount)) {
            printDiagnostic(`… ${step.label}`)
        }
        printedActivityCount = message.activity.length
        if (message.status !== "STREAMING") {
            return message
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `The account agent did not answer within ${timeoutMinutes} minutes. Check back with: spaceboy ask --conversation ${conversationId} "<follow-up>"`,
            )
        }
        await sleep(pollIntervalMs)
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
