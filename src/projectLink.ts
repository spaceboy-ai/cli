import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { CliError, EXIT_USAGE } from "./errors.js"

/**
 * `spaceboy init` links a folder to its project in .spaceboy/project.json
 * (kept out of git through .git/info/exclude), so later commands run from
 * that folder can omit --project.
 */
const linkFile = join(".spaceboy", "project.json")

export function writeProjectLink(dir: string, projectId: string): void {
    const file = join(dir, linkFile)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ projectId }, null, 2)}\n`)
}

/** The linked project of `dir` or its nearest parent, if any. */
export function readProjectLink(dir: string = process.cwd()): string | undefined {
    let current = resolve(dir)
    for (;;) {
        const file = join(current, linkFile)
        if (existsSync(file)) {
            try {
                const parsed = JSON.parse(readFileSync(file, "utf8")) as { projectId?: unknown }
                return typeof parsed.projectId === "string" ? parsed.projectId : undefined
            } catch {
                return undefined
            }
        }
        const parent = dirname(current)
        if (parent === current) {
            return undefined
        }
        current = parent
    }
}

/** Help text for every project-scoped command's --project option. */
export const projectOptionDescription = "Project id (default: the folder's `spaceboy init` link)"

/**
 * The one project resolution every project-scoped command uses: the
 * --project flag, else the init link of `dir` (default: the working
 * directory) or its nearest parent, else a usage error naming both.
 * `alternative` names another flag the command also accepts in place of a
 * project (e.g. "--deploy <deployId>"), so the error lists it too.
 */
export function requireProjectId(option: string | undefined, dir?: string, alternative?: string): string {
    const projectId = option ?? readProjectLink(dir)
    if (projectId === undefined) {
        const flags = alternative ? `${alternative} or --project <projectId>` : "--project <projectId>"
        throw new CliError(
            `Pass ${flags}, or run this inside a folder created by \`spaceboy init\`.`,
            EXIT_USAGE,
        )
    }
    return projectId
}
