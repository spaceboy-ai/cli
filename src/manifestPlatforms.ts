import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CliError, EXIT_USAGE } from "./errors.js"

/**
 * The apps a project builds live in one place: `platforms` in the project's
 * `repobot.deploy.json`. WEB is always on; IOS and ANDROID are switched on
 * explicitly. `spaceboy platforms enable` writes the same field on the
 * server (and commits it there); this module writes it in a local checkout,
 * so a folder that `start` just downloaded carries the choice in its next
 * `push`. The rules mirror the server's `effectiveManifestPlatforms` /
 * `toggleManifestPlatform`: canonical order WEB, IOS, ANDROID, unknown
 * strings dropped, other manifest fields kept, four-space JSON.
 */
export const MANIFEST_FILE = "repobot.deploy.json"

const allPlatforms = ["WEB", "IOS", "ANDROID"] as const
export type ManifestPlatform = (typeof allPlatforms)[number]
export type MobilePlatform = Exclude<ManifestPlatform, "WEB">

/** `ios,android` (any case, `web` allowed and ignored) → the mobile platforms named. */
export function parsePlatformList(raw: string): MobilePlatform[] {
    const named = new Set<MobilePlatform>()
    for (const part of raw.split(",").map((value) => value.trim().toLowerCase()).filter((value) => value !== "")) {
        if (part === "web") {
            continue
        }
        if (part !== "ios" && part !== "android") {
            throw new CliError(`Unknown platform "${part}" in --platforms. Use ios, android or ios,android (web is always on).`, EXIT_USAGE)
        }
        named.add(part === "ios" ? "IOS" : "ANDROID")
    }
    return allPlatforms.filter((platform): platform is MobilePlatform => named.has(platform as MobilePlatform))
}

/** WEB plus the named platforms, in canonical order, unknown values dropped. */
export function effectivePlatforms(named: readonly string[] | undefined): ManifestPlatform[] {
    const set = new Set<string>(named ?? [])
    set.add("WEB")
    return allPlatforms.filter((platform) => set.has(platform))
}

export interface ManifestPlatformsResult {
    /** The manifest's platforms after the change. */
    platforms: ManifestPlatform[]
    changed: boolean
}

/**
 * Turns `enable` on in `dir`'s repobot.deploy.json. Undefined when the
 * checkout has no manifest (a client-only starter), so the caller can say
 * so instead of guessing.
 */
export function enableManifestPlatforms(dir: string, enable: readonly MobilePlatform[]): ManifestPlatformsResult | undefined {
    const file = join(dir, MANIFEST_FILE)
    if (!existsSync(file)) {
        return undefined
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    const existing = Array.isArray(parsed["platforms"])
        ? parsed["platforms"].filter((value): value is string => typeof value === "string")
        : undefined
    const current = effectivePlatforms(existing)
    const next = effectivePlatforms([...current, ...enable])
    const changed = JSON.stringify(next) !== JSON.stringify(current)
    if (changed) {
        writeFileSync(file, `${JSON.stringify({ ...parsed, platforms: next }, null, 4)}\n`)
    }
    return { platforms: next, changed }
}
