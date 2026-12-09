import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { buildBanner, buildLaunch, type LaunchFacts } from "./art.js"
import { cliStateDir } from "./config.js"
import { play } from "./motion.js"

/**
 * SPACEBOY_DEMO_ART=banner|launch forces the art for a look: a bare
 * `spaceboy` plays the chosen piece (the launch with sample facts) even
 * with a launch marker set. The gate still applies (a pipe, --json, CI or an
 * agent gets nothing), so this is harmless in production.
 */
function demo(): "banner" | "launch" | undefined {
    const value = process.env["SPACEBOY_DEMO_ART"]
    return value === "banner" || value === "launch" ? value : undefined
}

/** Bare `spaceboy`: plays the banner for a person at a terminal. False means print today's banner. */
export async function playBanner(version: string): Promise<boolean> {
    if (demo() === "launch") {
        const result = await play(buildLaunch({ commit: "4f9c2e1", took: "1m 48s", url: "https://bookings.example.app" }))
        return result.mode !== "plain"
    }
    const result = await play(buildBanner(version))
    return result.mode !== "plain"
}

// The deploy payload does not say whether this is a project's first
// production publish, and no network call is added to find out: a small
// marker file per project in the CLI's state directory (beside the config)
// records that a production deploy has succeeded from this machine.
function markerPath(projectId: string): string {
    return join(cliStateDir(), "published", `${projectId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`)
}

/** True once, per project and machine: the first successful production deploy. Records it either way. */
export function takeFirstPublish(projectId: string): boolean {
    try {
        const path = markerPath(projectId)
        if (existsSync(path)) return false
        mkdirSync(join(cliStateDir(), "published"), { recursive: true })
        writeFileSync(path, `${JSON.stringify({ firstProductionDeploy: new Date().toISOString() })}\n`)
        return true
    } catch {
        return false
    }
}

/** Records a successful production publish without playing anything (a release that merged and deployed). */
export function markPublished(projectId: string): void {
    takeFirstPublish(projectId)
}

/** How long a deploy took, as "1m 48s", from its own timestamps (undefined when either is missing). */
export function tookText(createdTime: string, finishedAt: string | null): string | undefined {
    if (!finishedAt) return undefined
    const seconds = Math.round((Date.parse(finishedAt) - Date.parse(createdTime)) / 1000)
    if (!Number.isFinite(seconds) || seconds < 0) return undefined
    return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
}

/**
 * The launch, after a first successful production publish. Returns true when
 * art was written to stdout (the caller then leaves out its own `Live:` line,
 * which the final frame carries); false leaves the command's output as it was.
 */
export async function playLaunch(facts: LaunchFacts): Promise<boolean> {
    const result = await play(buildLaunch(facts))
    return result.mode !== "plain"
}
