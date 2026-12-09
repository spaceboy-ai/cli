import { readFile, stat } from "node:fs/promises"
import { basename, extname } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE } from "../errors.js"
import {
    ChatAgentActionsData,
    ChatConversationsData,
    ChatMessagesData,
    CreateAccountAssetUploadData,
    FinalizeAccountAssetData,
    GqlChatAgentAction,
    GqlChatMessage,
    LaunchVibeSessionData,
    SendChatMessageData,
    TrackWorkspaceRunData,
    chatAgentActionsQuery,
    chatConversationsQuery,
    chatMessagesQuery,
    createAccountAssetUploadMutation,
    finalizeAccountAssetMutation,
    launchVibeSessionMutation,
    sendChatMessageMutation,
    trackWorkspaceRunMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printLine } from "../output.js"
import { newIdempotencyKey, resolveEnvironment } from "../resolve.js"
import { isTerminal, waitForSession } from "./session.js"

const pollIntervalMs = 3_000
const defaultTimeoutMinutes = 30

export function registerAgentCommands(program: Command): void {
    const agent = program
        .command("agent")
        .description("Talk to the Spaceboy building agent")

    agent
        .command("message <text>")
        .description("Send a prompt to the agent (ensures the workspace session is running)")
        .option("--env <environmentId>", "Environment id")
        .option("--project <projectId>", "Project id (uses its sandbox by default)")
        .option("--mode <mode>", "sandbox, development, or production", "sandbox")
        .option("--conversation <conversationId>", "Continue an existing conversation")
        .option(
            "--file <path>",
            "Attach an image or document (repeatable; png, jpeg, webp, gif, pdf, txt, md, csv)",
            (value: string, previous: string[]) => [...previous, value],
            [] as string[],
        )
        .option("--no-wait", "Return after the message is accepted, without waiting for the reply")
        .option(
            "--track",
            "Also record the run as a tracked task (visible in spaceboy tasks and the dashboard hub)",
        )
        .option(
            "--timeout <minutes>",
            "How long --wait polls before failing",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (
                text: string,
                options: {
                    env?: string
                    project?: string
                    mode?: string
                    conversation?: string
                    file: string[]
                    wait: boolean
                    track?: boolean
                    timeout: string
                },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const environment = await resolveEnvironment({
                    environmentId: options.env,
                    projectId: options.project,
                    mode: options.mode,
                })

                // Upload attachments before launching the session so a bad
                // path or unsupported type fails fast.
                const attachments = []
                for (const filePath of options.file) {
                    attachments.push(await uploadAttachment(filePath))
                    if (!json) {
                        printDiagnostic(`Attached: ${filePath}`)
                    }
                }

                // The agent runs inside the workspace session; make sure one is
                // up. Headless launch: nobody watches the stream from the CLI,
                // so the session runs on the CPU lane and leaves GPU capacity
                // for dashboard users.
                const launch = await graphqlRequest<LaunchVibeSessionData>(
                    launchVibeSessionMutation,
                    { input: { environmentId: environment.id, interactive: false } },
                )
                if (!isTerminal(launch.userDidLaunchVibeSession)) {
                    printDiagnostic("Starting workspace session...")
                    const ready = await waitForSession(environment.id)
                    if (ready.status !== "READY") {
                        throw new CliError(
                            ready.failureReason ?? `Session ended with status ${ready.status}.`,
                        )
                    }
                }

                const sent = await graphqlRequest<SendChatMessageData>(sendChatMessageMutation, {
                    input: {
                        environmentId: environment.id,
                        conversationId: options.conversation,
                        text,
                        attachments: attachments.length > 0 ? attachments : undefined,
                        idempotencyKey: newIdempotencyKey(),
                    },
                })
                const { conversation, assistantMessage } = sent.sendChatMessage
                if (!json) {
                    printDiagnostic(`Conversation: ${conversation.id}`)
                }

                // --track mirrors the in-flight run as a CLI-origin tracked
                // task; it resolves on the run's terminal chat event.
                let trackedTaskId: string | undefined
                if (options.track) {
                    const tracked = await graphqlRequest<TrackWorkspaceRunData>(
                        trackWorkspaceRunMutation,
                        {
                            input: {
                                conversationId: conversation.id,
                                label: taskLabelFromText(text),
                                idempotencyKey: newIdempotencyKey(),
                            },
                        },
                    )
                    trackedTaskId = tracked.trackWorkspaceRun.id
                    if (!json) {
                        printDiagnostic(`Tracked task: ${trackedTaskId}`)
                    }
                }
                if (!options.wait) {
                    if (json) {
                        printJson({
                            conversationId: conversation.id,
                            assistantMessageId: assistantMessage.id,
                            status: assistantMessage.status,
                            ...(trackedTaskId !== undefined ? { trackedTaskId } : {}),
                        })
                    } else {
                        printDiagnostic("Message accepted. Follow it with: spaceboy agent tail")
                    }
                    return
                }

                const finished = await waitForAssistant(
                    conversation.id,
                    assistantMessage.id,
                    Number(options.timeout),
                )
                const actions = await relevantChatAgentActions(conversation.id, finished.id)
                if (json) {
                    printJson({
                        conversationId: conversation.id,
                        message: finished,
                        actions,
                        ...(trackedTaskId !== undefined ? { trackedTaskId } : {}),
                    })
                } else {
                    printLine(finished.text)
                    printImageAttachments(finished)
                    printChatAgentActions(actions)
                }
                if (finished.status === "FAILED") {
                    throw new CliError(finished.error ?? "The agent run failed.", EXIT_FAILURE)
                }
            },
        )

    agent
        .command("tail")
        .description(
            "Follow a conversation until the assistant finishes (defaults to the latest conversation)",
        )
        .option("--conversation <conversationId>", "Conversation id (default: the most recent one)")
        .option("--env <environmentId>", "Environment id")
        .option("--project <projectId>", "Project id (uses its sandbox by default)")
        .option("--mode <mode>", "sandbox, development, or production", "sandbox")
        .option(
            "--timeout <minutes>",
            "How long to follow before giving up",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (options: {
                conversation?: string
                env?: string
                project?: string
                mode?: string
                timeout: string
            }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const conversationId =
                    options.conversation ??
                    (await resolveLatestConversationId({
                        environmentId: options.env,
                        projectId: options.project,
                        mode: options.mode,
                    }))
                if (!json && !options.conversation) {
                    printDiagnostic(`Conversation: ${conversationId}`)
                }
                const data = await graphqlRequest<ChatMessagesData>(chatMessagesQuery, {
                    input: { conversationId },
                })
                const lastAssistant = [...data.chatMessages]
                    .reverse()
                    .find((message) => message.role === "ASSISTANT")
                if (!lastAssistant) {
                    throw new CliError("No assistant message in this conversation yet.")
                }
                const finished =
                    lastAssistant.status === "STREAMING"
                        ? await waitForAssistant(
                              conversationId,
                              lastAssistant.id,
                              Number(options.timeout),
                          )
                        : lastAssistant
                const actions = await relevantChatAgentActions(conversationId, finished.id)
                if (json) {
                    printJson({ ...finished, actions })
                } else {
                    printLine(finished.text)
                    printImageAttachments(finished)
                    printChatAgentActions(actions)
                }
                if (finished.status === "FAILED") {
                    throw new CliError(finished.error ?? "The agent run failed.", EXIT_FAILURE)
                }
            },
        )
}

/** Types the asset service accepts, keyed by file extension. */
export const contentTypesByExtension: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".csv": "text/csv",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
}

const maxAttachmentBytes = 25 * 1024 * 1024
// Mirrors AccountAssetService's kind-aware ceiling: recorded product footage
// (the social drafting flow's screen captures) runs far larger than stills.
const maxVideoAttachmentBytes = 512 * 1024 * 1024

export interface ChatAttachmentRef {
    assetId: string
    name: string
    contentType: string
}

/**
 * Uploads a local file into the account's asset library (create signed URL,
 * PUT the bytes, finalize) and returns the attachment ref for the chat
 * message — the same three-step flow the dashboard's library uses. Setup's
 * inspiration uploads reuse it.
 */
export async function uploadAttachment(filePath: string): Promise<ChatAttachmentRef> {
    const contentType = contentTypesByExtension[extname(filePath).toLowerCase()]
    if (!contentType) {
        throw new CliError(
            `Unsupported attachment type: ${filePath}. ` +
                `Supported: ${Object.keys(contentTypesByExtension).join(", ")}`,
        )
    }
    let byteSize: number
    try {
        byteSize = (await stat(filePath)).size
    } catch {
        throw new CliError(`Could not read the attachment file: ${filePath}`)
    }
    const maxBytes = contentType.startsWith("video/") ? maxVideoAttachmentBytes : maxAttachmentBytes
    if (byteSize > maxBytes) {
        throw new CliError(
            `Attachment exceeds the ${Math.floor(maxBytes / (1024 * 1024))}MB limit: ${filePath}`,
        )
    }

    const created = await graphqlRequest<CreateAccountAssetUploadData>(
        createAccountAssetUploadMutation,
        {
            input: {
                name: basename(filePath),
                contentType,
                byteSize,
                idempotencyKey: newIdempotencyKey(),
            },
        },
    )
    const session = created.createAccountAssetUpload

    const contents = await readFile(filePath)
    let putResponse: Response
    try {
        putResponse = await fetch(session.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": contentType },
            body: new Uint8Array(contents),
        })
    } catch (error) {
        throw new CliError(
            `Could not reach the storage service to upload ${filePath}: ${
                error instanceof Error ? error.message : String(error)
            }`,
        )
    }
    if (!putResponse.ok) {
        throw new CliError(`Uploading ${filePath} failed (HTTP ${putResponse.status}).`)
    }

    const finalized = await graphqlRequest<FinalizeAccountAssetData>(finalizeAccountAssetMutation, {
        input: { assetId: session.asset.id },
    })
    const asset = finalized.finalizeAccountAsset
    return { assetId: asset.id, name: asset.name, contentType: asset.contentType }
}

/**
 * Finds the newest conversation in the target environment so `agent tail`
 * works right after `agent message` without copying ids around.
 */
async function resolveLatestConversationId(options: {
    environmentId?: string
    projectId?: string
    mode?: string
}): Promise<string> {
    const environment = await resolveEnvironment(options)
    const data = await graphqlRequest<ChatConversationsData>(chatConversationsQuery, {
        input: { environmentId: environment.id },
    })
    const latest = data.chatConversations[0]
    if (!latest) {
        throw new CliError(
            "No conversations in this environment yet. Send one with: spaceboy agent message <text>",
        )
    }
    return latest.id
}

/**
 * Polls the conversation until the assistant message leaves STREAMING,
 * echoing incremental text to stderr so agents can observe progress.
 */
async function waitForAssistant(
    conversationId: string,
    assistantMessageId: string,
    timeoutMinutes: number,
): Promise<GqlChatMessage> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    let printedLength = 0
    for (;;) {
        const data = await graphqlRequest<ChatMessagesData>(chatMessagesQuery, {
            input: { conversationId },
        })
        const message = data.chatMessages.find((entry) => entry.id === assistantMessageId)
        if (!message) {
            throw new CliError("The assistant message disappeared while waiting.")
        }
        if (message.text.length > printedLength) {
            printDiagnostic(message.text.slice(printedLength))
            printedLength = message.text.length
        }
        if (message.status !== "STREAMING") {
            return message
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `The agent did not finish within ${timeoutMinutes} minutes. Follow up with: spaceboy agent tail --conversation ${conversationId}`,
            )
        }
        await sleep(pollIntervalMs)
    }
}

/**
 * The confirmation cards worth surfacing with a turn: cards anchored to the
 * finished reply, plus every still-PROPOSED card regardless of anchor — a
 * proposal must never be invisible just because it predates this reply or
 * was minted without a message anchor.
 */
async function relevantChatAgentActions(
    conversationId: string,
    replyMessageId: string,
): Promise<GqlChatAgentAction[]> {
    const data = await graphqlRequest<ChatAgentActionsData>(chatAgentActionsQuery, {
        input: { conversationId },
    })
    return data.chatAgentActions.filter(
        (action) => action.messageId === replyMessageId || action.status === "PROPOSED",
    )
}

/**
 * The confirmation protocol in the terminal, workspace-agent flavor: each
 * card prints as a block ending in the exact `spaceboy confirm` command.
 * Unlike `ask` there is no inline y/N prompt — `agent message` is routinely
 * scripted, so resolving always goes through the explicit confirm command.
 *
 * In-pod guard: under an AGENT_SESSION key ($REPOBOT_AGENT_SESSION, set by
 * the pod bootstrap) the resolve mutation is not on the key's allow-list,
 * so the confirm hint would only mislead the in-pod agent into trying it.
 * The block states the card was shown to the user instead — the same
 * contract as `spaceboy actions propose`.
 */
function printChatAgentActions(actions: GqlChatAgentAction[]): void {
    const isAgentSession = Boolean(process.env["REPOBOT_AGENT_SESSION"])
    for (const action of actions) {
        printLine("")
        const marker =
            action.consequenceClass === "REVERSIBLE"
                ? action.consequenceClass
                : `⚠ ${action.consequenceClass}`
        printLine(`▶ ${action.title} [${marker}]`)
        printLine(`  ${action.summary}`)
        if (action.costEstimateUsd != null) {
            printLine(`  Estimated cost: $${action.costEstimateUsd.toFixed(2)}`)
        }
        if (action.status === "EXECUTED") {
            printLine(`  ✔ ${action.resultSummary ?? "Done."}`)
            continue
        }
        if (action.status === "DENIED") {
            printLine("  ✖ Denied — nothing was run.")
            continue
        }
        if (action.status === "FAILED") {
            printLine(`  ✖ ${action.error ?? "The action could not be executed."}`)
            continue
        }
        if (isAgentSession) {
            if (action.choices && action.choices.length > 0) {
                printLine("  The card offers choices:")
                for (const choice of action.choices) {
                    const detail = choice.description ? ` — ${choice.description}` : ""
                    printLine(`    ${choice.label}${detail}`)
                }
            }
            printLine(
                "  A confirmation card was shown to the user. It runs only if they confirm — do not claim the action happened.",
            )
        } else if (action.choices && action.choices.length > 0) {
            printLine("  Pick one to run it:")
            for (const choice of action.choices) {
                const detail = choice.description ? ` — ${choice.description}` : ""
                printLine(`    ${choice.label}${detail}`)
                printLine(`      spaceboy confirm ${action.id} --choice ${choice.id}`)
            }
        } else {
            printLine(`  To run it: spaceboy confirm ${action.id}`)
        }
    }
}

/**
 * Images the agent generated during the run: printed after the reply text
 * with their signed URLs (JSON mode already carries them on the message
 * object). URLs are short-lived; the assets live on in the account library.
 */
function printImageAttachments(message: GqlChatMessage): void {
    for (const attachment of message.attachments ?? []) {
        if (attachment.contentType.startsWith("image/") && attachment.url) {
            printLine(`[image] ${attachment.name} — ${attachment.url}`)
        }
    }
}

/** A card label from the prompt's first line, clipped to card width. */
function taskLabelFromText(text: string): string {
    const firstLine = text.split("\n")[0]?.trim() || "Agent task"
    return firstLine.length > 90 ? `${firstLine.slice(0, 87)}…` : firstLine
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
