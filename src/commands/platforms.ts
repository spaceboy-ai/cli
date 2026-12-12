import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import { SetProjectPlatformData, setProjectPlatformMutation } from "../operations.js"
import { printJson, printLine, printSuccess } from "../output.js"
import { projectOptionDescription, requireProjectId } from "../projectLink.js"
import { newIdempotencyKey } from "../resolve.js"

type MobilePlatform = "ios" | "android"

const labels: Record<MobilePlatform, string> = { ios: "iOS", android: "Android" }

/** What turning a platform on leads to: the credentials it needs and the priced first build. */
function nextSteps(platform: MobilePlatform): string[] {
    if (platform === "ios") {
        return [
            "Connect an App Store Connect key (builds sign under your Apple team): `spaceboy integrations apple connect --issuer-id <uuid> --team-id <teamId> --key-file AuthKey_<KEYID>.p8`",
            "Build: `spaceboy build ios --confirm-charge 0.12` ($0.12 a minute; up to $7.20 is set aside from paid credit first, and only the minutes used are charged)",
        ]
    }
    return [
        "Build: `spaceboy build android --confirm-charge 0.02` ($0.02 a minute; up to $0.60 is set aside from paid credit first, and only the minutes used are charged). No credentials to connect.",
    ]
}

function parsePlatform(raw: string): MobilePlatform {
    const platform = raw.toLowerCase()
    if (platform !== "ios" && platform !== "android") {
        throw new CliError(`Unknown platform "${raw}". Use ios or android (web is always on).`, EXIT_USAGE)
    }
    return platform
}

/**
 * `spaceboy platforms enable|disable ios|android`: the same switch as
 * Project Settings > Platforms. The server records it in the project's
 * `repobot.deploy.json` (`platforms`) and commits it; nothing is built or
 * charged.
 */
export function registerPlatformsCommands(program: Command): void {
    const platforms = program
        .command("platforms")
        .description("Turn iOS or Android on or off for a project (the same switch as Project Settings > Platforms)")

    for (const action of ["enable", "disable"] as const) {
        platforms
            .command(action)
            .description(
                action === "enable"
                    ? "Turn a mobile platform on: edits `platforms` in repobot.deploy.json, then prints the credentials and the first (priced) build. Nothing is built or charged"
                    : "Turn a mobile platform off: removes it from `platforms` in repobot.deploy.json. Existing builds are kept",
            )
            .argument("<platform>", "ios or android")
            .option("--project <projectId>", projectOptionDescription)
            .action(async (platformArgument: string, options: { project?: string }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const platform = parsePlatform(platformArgument)
                const projectId = requireProjectId(options.project)
                const enabled = action === "enable"
                const data = await graphqlRequest<SetProjectPlatformData>(setProjectPlatformMutation, {
                    input: { projectId, platform: platform.toUpperCase(), enabled, idempotencyKey: newIdempotencyKey() },
                })
                const shape = data.setProjectPlatform
                const next = enabled ? nextSteps(platform) : []
                if (json) {
                    printJson({
                        projectId: shape.projectId,
                        platform: platform.toUpperCase(),
                        enabled,
                        platforms: shape.platforms,
                        manifest: "repobot.deploy.json",
                        next,
                    })
                    return
                }
                printSuccess(
                    `${labels[platform]} ${enabled ? "enabled" : "disabled"} for project ${shape.projectId}: platforms in repobot.deploy.json are now ${shape.platforms.join(", ")}.`,
                )
                printLine("The change is committed to the project's repository; run `git pull` in a local clone to get it.")
                if (next.length > 0) {
                    printLine("")
                    printLine("Next:")
                    next.forEach((step, index) => printLine(`  ${String(index + 1)}. ${step}`))
                }
            })
    }
}
