import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError } from "../errors.js"
import {
    GqlVibeSession,
    LaunchVibeSessionData,
    StopVibeSessionData,
    VibeSessionData,
    launchVibeSessionMutation,
    stopVibeSessionMutation,
    vibeSessionQuery,
} from "../operations.js"
import { printDiagnostic, printJson, printTable } from "../output.js"
import { resolveEnvironment } from "../resolve.js"

const pollIntervalMs = 3_000
const defaultTimeoutMinutes = 10

interface SessionTargetOptions {
    env?: string
    project?: string
    mode?: string
}

export function registerSessionCommands(program: Command): void {
    const session = program
        .command("session")
        .description("Workspace sessions (the live sandbox behind the agent)")

    const withTarget = (command: Command): Command =>
        command
            .option("--env <environmentId>", "Environment id")
            .option("--project <projectId>", "Project id (uses its sandbox by default)")
            .option("--mode <mode>", "sandbox, development, or production", "sandbox")

    withTarget(
        session
            .command("start")
            .description("Start (or reuse) the environment's workspace session")
            .option("--no-wait", "Return without waiting for READY")
            .option(
                "--interactive",
                "Prefer the high-quality GPU streaming lane (for watching in the dashboard)",
            )
            .option(
                "--timeout <minutes>",
                "How long --wait polls before failing",
                String(defaultTimeoutMinutes),
            ),
    ).action(async (options: SessionTargetOptions & { wait: boolean; interactive?: boolean; timeout: string }) => {
        const json = program.opts<{ json?: boolean }>().json === true
        const environment = await resolveEnvironment({
            environmentId: options.env,
            projectId: options.project,
            mode: options.mode,
        })
        const data = await graphqlRequest<LaunchVibeSessionData>(launchVibeSessionMutation, {
            // Headless by default: CLI sessions run on the CPU lane unless the
            // caller plans to watch the stream in the dashboard.
            input: { environmentId: environment.id, interactive: options.interactive === true },
        })
        let vibeSession = data.userDidLaunchVibeSession
        if (options.wait && !isTerminal(vibeSession)) {
            vibeSession = await waitForSession(environment.id, Number(options.timeout))
        }
        report(vibeSession, json)
        if (vibeSession.status === "FAILED") {
            throw new CliError(vibeSession.failureReason ?? "Session failed to start.")
        }
    })

    withTarget(
        session.command("status").description("Show the environment's session status"),
    ).action(async (options: SessionTargetOptions) => {
        const json = program.opts<{ json?: boolean }>().json === true
        const environment = await resolveEnvironment({
            environmentId: options.env,
            projectId: options.project,
            mode: options.mode,
        })
        const data = await graphqlRequest<VibeSessionData>(vibeSessionQuery, {
            input: { environmentId: environment.id },
        })
        if (!data.vibeSession) {
            if (json) {
                printJson(null)
            } else {
                printDiagnostic("No session for this environment.")
            }
            return
        }
        report(data.vibeSession, json)
    })

    withTarget(
        session.command("stop").description("Stop the environment's session"),
    ).action(async (options: SessionTargetOptions) => {
        const json = program.opts<{ json?: boolean }>().json === true
        const environment = await resolveEnvironment({
            environmentId: options.env,
            projectId: options.project,
            mode: options.mode,
        })
        const data = await graphqlRequest<StopVibeSessionData>(stopVibeSessionMutation, {
            input: { environmentId: environment.id },
        })
        report(data.userDidStopVibeSession, json)
    })
}

/** Polls until READY/FAILED/STOPPED, logging bootstrap-stage changes. */
export async function waitForSession(
    environmentId: string,
    timeoutMinutes: number = defaultTimeoutMinutes,
): Promise<GqlVibeSession> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    let lastStage: string | null = null
    for (;;) {
        const data = await graphqlRequest<VibeSessionData>(vibeSessionQuery, {
            input: { environmentId },
        })
        const vibeSession = data.vibeSession
        if (!vibeSession) {
            throw new CliError("The session disappeared while waiting for it to start.")
        }
        if (vibeSession.bootstrapStage && vibeSession.bootstrapStage !== lastStage) {
            lastStage = vibeSession.bootstrapStage
            const eta =
                vibeSession.estimatedSecondsRemaining != null
                    ? ` (~${vibeSession.estimatedSecondsRemaining}s remaining)`
                    : ""
            printDiagnostic(`Session ${vibeSession.id}: ${vibeSession.bootstrapStage}${eta}`)
        }
        if (isTerminal(vibeSession)) {
            return vibeSession
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `Session did not become ready within ${timeoutMinutes} minutes (status ${vibeSession.status}).`,
            )
        }
        await sleep(pollIntervalMs)
    }
}

export function isTerminal(vibeSession: GqlVibeSession): boolean {
    return (
        vibeSession.status === "READY" ||
        vibeSession.status === "FAILED" ||
        vibeSession.status === "STOPPED"
    )
}

function report(vibeSession: GqlVibeSession, json: boolean): void {
    if (json) {
        printJson(vibeSession)
        return
    }
    printTable(
        ["ID", "ENVIRONMENT", "STATUS", "STAGE"],
        [
            [
                vibeSession.id,
                vibeSession.environmentId,
                vibeSession.status,
                vibeSession.bootstrapStage ?? "-",
            ],
        ],
    )
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
