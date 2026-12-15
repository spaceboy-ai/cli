import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    AndroidBuildByIdData,
    AndroidBuildLogData,
    AndroidBuildsData,
    CancelAndroidBuildData,
    CancelIosBuildData,
    GqlAndroidBuild,
    GqlIosBuild,
    GqlMobileBuildLog,
    IosBuildByIdData,
    IosBuildLogData,
    IosBuildsData,
    RequestAndroidBuildData,
    RequestIosBuildData,
    androidBuildByIdQuery,
    androidBuildLogQuery,
    androidBuildsQuery,
    cancelAndroidBuildMutation,
    cancelIosBuildMutation,
    iosBuildByIdQuery,
    iosBuildLogQuery,
    iosBuildsQuery,
    requestAndroidBuildMutation,
    requestIosBuildMutation,
} from "../operations.js"
import {
    formatInstant,
    printDiagnostic,
    printJson,
    printLine,
    printSuccess,
    printTable,
} from "../output.js"
import { projectOptionDescription, requireProjectId } from "../projectLink.js"
import { newIdempotencyKey } from "../resolve.js"

const terminalStatuses = new Set(["SUCCEEDED", "FAILED", "CANCELED"])
const activeStatuses = new Set(["QUEUED", "RUNNING"])
// Polling is the progress channel: the backend advances an active build's
// state machine on every read, so the wait loop below is what moves builds
// through DISPATCHING -> BUILDING -> PUBLISHING.
const pollIntervalMs = 5_000
// Mobile builds run on GitHub-hosted runners and routinely take 10-20 minutes.
const defaultTimeoutMinutes = 45

type MobilePlatform = "ios" | "android"

const buildKinds: Record<MobilePlatform, { kinds: string[]; defaultKind: string }> = {
    ios: { kinds: ["TESTFLIGHT"], defaultKind: "TESTFLIGHT" },
    android: { kinds: ["APK"], defaultKind: "APK" },
}

type MobileBuild = GqlIosBuild | GqlAndroidBuild

export function registerBuildCommands(program: Command): void {
    program
        .command("build")
        .description(
            "Build the project's iOS or Android app for a real device (TestFlight or a signed-APK link)",
        )
        .argument("<platform>", "ios or android")
        .option("--project <projectId>", projectOptionDescription)
        .option("--kind <kind>", "ios: testflight; android: apk")
        .option(
            "--confirm-charge <usd>",
            "the per-minute price you agree to (0.12 iOS, 0.02 Android), where builds are charged per runner minute from paid credits; without it the command states the price and starts nothing (exit 4)",
        )
        .option("--no-wait", "Return immediately after queueing the build")
        .option(
            "--timeout <minutes>",
            "How long --wait polls before failing",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (
                platformArgument: string,
                options: { project?: string; kind?: string; confirmCharge?: string; wait: boolean; timeout: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const platform = parsePlatform(platformArgument)
                const kind = parseKind(platform, options.kind)
                const confirmChargeUsd = parsePerMinuteConfirmCharge(options.confirmCharge)
                // Where builds are charged per minute, the server refuses an
                // unconfirmed request with CHARGE_CONFIRMATION_REQUIRED (exit
                // 4): the price, the most one build can cost and the exact
                // command to start it, in --json as error.details.usageBilling.
                let build = await requestBuild(platform, requireProjectId(options.project), kind, confirmChargeUsd)
                printDiagnostic(
                    `${platformLabel(platform)} ${kind.toLowerCase()} build ${build.id}: ${build.status}`,
                )
                if (confirmChargeUsd !== undefined) {
                    printDiagnostic(
                        `Charged at $${confirmChargeUsd} a minute of runner time, as confirmed; the unused part of what was set aside is returned when the build ends.`,
                    )
                }
                // The request returns an existing build when one is already
                // active or just finished; only poll when there is progress
                // left to watch.
                if (options.wait && !terminalStatuses.has(build.status)) {
                    build = await waitForBuild(platform, build.id, Number(options.timeout))
                }
                if (json) {
                    printJson(build)
                } else {
                    printBuilds([build])
                }
                if (build.status === "FAILED") {
                    throw new CliError(build.failureReason ?? "Build failed.", EXIT_FAILURE)
                }
                if (build.status === "SUCCEEDED") {
                    printResultLinks(build)
                }
            },
        )

    program
        .command("build-cancel")
        .description("Cancel an in-flight mobile build")
        .argument("<platform>", "ios or android")
        .option("--build <buildId>", "Build to cancel")
        .option("--project <projectId>", "Cancel the active build of this project (default: the folder's `spaceboy init` link)")
        .action(
            async (
                platformArgument: string,
                options: { build?: string; project?: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const platform = parsePlatform(platformArgument)
                const buildId =
                    options.build ?? (await findActiveBuildId(platform, options.project))
                const build = await cancelBuild(platform, buildId)
                if (json) {
                    printJson(build)
                } else {
                    printBuilds([build])
                }
                if (build.status === "CANCELED") {
                    printSuccess("Build canceled.")
                } else {
                    printDiagnostic(
                        `Build already finished with status ${build.status}; nothing to cancel.`,
                    )
                }
            },
        )

    program
        .command("builds")
        .description("List recent mobile builds for a project")
        .argument("<platform>", "ios or android (`builds list ios` means the same as `builds ios`)")
        .argument("[platformAfterList]")
        .option("--project <projectId>", projectOptionDescription)
        .option("--limit <count>", "Max builds to return", "10")
        .action(
            async (
                first: string,
                second: string | undefined,
                options: { project?: string; limit: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const listWord = first === "list" || first === "ls"
                if (!listWord && second !== undefined) {
                    throw new CliError(`\`builds\` takes one platform (ios or android); got "${first} ${second}".`, EXIT_USAGE)
                }
                const platformArgument = listWord ? second : first
                if (platformArgument === undefined) {
                    throw new CliError("`builds list` needs a platform: spaceboy builds list ios (or android).", EXIT_USAGE)
                }
                const platform = parsePlatform(platformArgument)
                const builds = await listBuilds(platform, requireProjectId(options.project), Number(options.limit))
                if (json) {
                    printJson(builds)
                    return
                }
                printBuilds(builds)
            },
        )

    program
        .command("build-logs")
        .description(
            "Print a mobile build's log (the latest build of the project by default). Known credential patterns and the build's stored secrets are masked; what your own code prints in another form is not. GitHub keeps build logs 90 days",
        )
        .argument("<platform>", "ios or android")
        .option("--build <buildId>", "Build whose log to print")
        .option("--project <projectId>", "Print the latest build of this project (default: the folder's `spaceboy init` link)")
        .action(async (platformArgument: string, options: { build?: string; project?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const platform = parsePlatform(platformArgument)
            const buildId = options.build ?? (await latestBuildId(platform, options.project))
            const buildLog = await getBuildLog(platform, buildId)
            if (json) {
                printJson(buildLog)
                return
            }
            if (!buildLog.available) {
                printDiagnostic(buildLog.note ?? `No log for build ${buildId} yet.`)
                return
            }
            if (buildLog.truncated) {
                printDiagnostic(`(the log is long: only its end is shown)`)
            }
            printLine(buildLog.text)
            if (buildLog.failedSteps.length > 0) {
                printDiagnostic(`Failed step: ${buildLog.failedSteps.join(", ")}`)
            }
            const side = failureSideText(buildLog.failureClass)
            if (side) {
                printDiagnostic(`Failed on: ${side} (${buildLog.failureClass ?? ""})`)
            }
        })
}

async function getBuildLog(platform: MobilePlatform, buildId: string): Promise<GqlMobileBuildLog> {
    const input = { buildId }
    if (platform === "ios") {
        return (await graphqlRequest<IosBuildLogData>(iosBuildLogQuery, { input })).iosBuildLog
    }
    return (await graphqlRequest<AndroidBuildLogData>(androidBuildLogQuery, { input })).androidBuildLog
}

async function latestBuildId(platform: MobilePlatform, projectId: string | undefined): Promise<string> {
    const [latest] = await listBuilds(platform, requireProjectId(projectId, undefined, "--build <buildId>"), 1)
    if (!latest) {
        throw new CliError(`No ${platformLabel(platform)} build found for this project.`, EXIT_FAILURE)
    }
    return latest.id
}

function parsePlatform(raw: string): MobilePlatform {
    const platform = raw.toLowerCase()
    if (platform !== "ios" && platform !== "android") {
        throw new CliError(`Unknown platform "${raw}". Use ios or android.`, EXIT_USAGE)
    }
    return platform
}

function parseKind(platform: MobilePlatform, raw: string | undefined): string {
    const { kinds, defaultKind } = buildKinds[platform]
    if (!raw) {
        return defaultKind
    }
    const kind = raw.toUpperCase()
    if (!kinds.includes(kind)) {
        throw new CliError(
            `Unknown ${platform} build kind "${raw}". Use ${kinds
                .map((value) => value.toLowerCase())
                .join(" or ")}.`,
            EXIT_USAGE,
        )
    }
    return kind
}

function platformLabel(platform: MobilePlatform): string {
    return platform === "ios" ? "iOS" : "Android"
}

/**
 * `--confirm-charge 0.12`: the per-minute price in USD (cents), stated back.
 * undefined when the flag is absent. The server compares it with the price.
 */
export function parsePerMinuteConfirmCharge(raw: string | undefined): number | undefined {
    if (raw === undefined) {
        return undefined
    }
    const value = Number(raw)
    if (!/^\d+(\.\d{1,2})?$/.test(raw.trim()) || !Number.isFinite(value) || value <= 0) {
        throw new CliError(
            `--confirm-charge takes the per-minute price in dollars that the refusal states (for example 0.12), not "${raw}".`,
            EXIT_USAGE,
        )
    }
    return value
}

async function requestBuild(
    platform: MobilePlatform,
    projectId: string,
    kind: string,
    confirmChargeUsd?: number,
): Promise<MobileBuild> {
    const input = {
        projectId,
        kind,
        idempotencyKey: newIdempotencyKey(),
        ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}),
    }
    if (platform === "ios") {
        const data = await graphqlRequest<RequestIosBuildData>(requestIosBuildMutation, { input })
        return data.userDidRequestIosBuild
    }
    const data = await graphqlRequest<RequestAndroidBuildData>(requestAndroidBuildMutation, {
        input,
    })
    return data.userDidRequestAndroidBuild
}

async function getBuildById(platform: MobilePlatform, buildId: string): Promise<MobileBuild> {
    const input = { buildId }
    if (platform === "ios") {
        const data = await graphqlRequest<IosBuildByIdData>(iosBuildByIdQuery, { input })
        return data.iosBuildById
    }
    const data = await graphqlRequest<AndroidBuildByIdData>(androidBuildByIdQuery, { input })
    return data.androidBuildById
}

async function listBuilds(
    platform: MobilePlatform,
    projectId: string,
    limit: number,
): Promise<MobileBuild[]> {
    const input = { projectId, limit }
    if (platform === "ios") {
        const data = await graphqlRequest<IosBuildsData>(iosBuildsQuery, { input })
        return data.iosBuilds
    }
    const data = await graphqlRequest<AndroidBuildsData>(androidBuildsQuery, { input })
    return data.androidBuilds
}

async function cancelBuild(platform: MobilePlatform, buildId: string): Promise<MobileBuild> {
    const input = { buildId }
    if (platform === "ios") {
        const data = await graphqlRequest<CancelIosBuildData>(cancelIosBuildMutation, { input })
        return data.userDidCancelIosBuild
    }
    const data = await graphqlRequest<CancelAndroidBuildData>(cancelAndroidBuildMutation, {
        input,
    })
    return data.userDidCancelAndroidBuild
}

async function findActiveBuildId(
    platform: MobilePlatform,
    projectId: string | undefined,
): Promise<string> {
    const builds = await listBuilds(platform, requireProjectId(projectId, undefined, "--build <buildId>"), 10)
    const active = builds.find((build) => activeStatuses.has(build.status))
    if (!active) {
        throw new CliError(
            `No active ${platformLabel(platform)} build found for this project.`,
            EXIT_FAILURE,
        )
    }
    return active.id
}

async function waitForBuild(
    platform: MobilePlatform,
    buildId: string,
    timeoutMinutes: number,
): Promise<MobileBuild> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    let lastStage: string | null = null
    for (;;) {
        const build = await getBuildById(platform, buildId)
        if (build.stage && build.stage !== lastStage) {
            lastStage = build.stage
            printDiagnostic(`Build ${build.id}: ${build.status} (${build.stage})`)
        }
        if (terminalStatuses.has(build.status)) {
            return build
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `Build ${buildId} did not finish within ${timeoutMinutes} minutes (status ${build.status}).`,
            )
        }
        await sleep(pollIntervalMs)
    }
}

/** The user-facing artifact links for a finished build, one per line. */
function printResultLinks(build: MobileBuild): void {
    if ("testflightUrl" in build && build.testflightUrl) {
        printSuccess(`TestFlight: ${build.testflightUrl}`)
    }
    if ("notice" in build && build.notice) {
        printLine(`Skipped: ${build.notice}`)
    }
    if ("apkDownloadUrl" in build && build.apkDownloadUrl) {
        printSuccess(`APK download (short-lived link): ${build.apkDownloadUrl}`)
    }
}

function printBuilds(builds: MobileBuild[]): void {
    printTable(
        ["ID", "KIND", "STATUS", "RESULT", "CREATED"],
        builds.map((build) => [
            build.id,
            build.kind,
            build.status + (build.stage ? `/${build.stage}` : ""),
            buildResultCell(build),
            formatInstant(build.createdTime),
        ]),
    )
}

/** Whose side a failed build failed on, in words (the server's failureClass). */
export function failureSideText(failureClass: string | null | undefined): string | undefined {
    if (failureClass === "PLATFORM") {
        return "a step of Spaceboy's, not your project"
    }
    if (failureClass === "CUSTOMER") {
        return "the project's own build"
    }
    return undefined
}

function buildResultCell(build: MobileBuild): string {
    const side = build.status === "FAILED" ? failureSideText(build.failureClass) : undefined
    if (side) {
        return `failed: ${side}`
    }
    if ("testflightUrl" in build && build.testflightUrl) {
        return build.testflightUrl
    }
    if ("apkDownloadUrl" in build && build.apkDownloadUrl) {
        return "apk ready (see build --json for the link)"
    }
    return "-"
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
