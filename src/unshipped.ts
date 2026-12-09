import { spawnSync } from "node:child_process"
import { graphqlRequest } from "./client.js"
import { RepoAdoptionsData, repoAdoptionsQuery } from "./operations.js"

/**
 * `deploy` rebuilds what is already hosted (the project's `main`); new
 * local commits reach it only through `push`. Agents ran `deploy` after
 * committing and believed their change was live. This compares the local
 * checkout with the commit the last accepted push shipped and describes
 * what the hosted copy does not have. Never blocks, never throws.
 */
export interface UnshippedLocalWork {
    /** Commits in HEAD that the last push did not ship; null when unknown. */
    commitsAhead: number | null
    /** Uncommitted changes to tracked files. */
    uncommittedChanges: number
    /** The local HEAD. */
    head: string
    /** The commit the last accepted push shipped (short sha from its label); null when never pushed. */
    lastPushed: string | null
    /** The command that ships the local work. */
    command: string
    message: string
}

function git(dir: string, args: string[]): { ok: boolean; out: string } {
    const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
    return { ok: result.status === 0 && !result.error, out: (result.stdout ?? "").trim() }
}

/** The short sha a push recorded in its source label (`<dir>@<sha8>`). */
function pushedShaOf(label: string | null): string | null {
    const match = label?.match(/@([0-9a-f]{7,40})$/)
    return match?.[1] ?? null
}

export async function findUnshippedLocalWork(dir: string, projectId: string): Promise<UnshippedLocalWork | null> {
    try {
        if (!git(dir, ["rev-parse", "--is-inside-work-tree"]).ok) {
            return null
        }
        const headResult = git(dir, ["rev-parse", "HEAD"])
        if (!headResult.ok) {
            return null
        }
        const head = headResult.out
        const uncommittedChanges = git(dir, ["status", "--porcelain", "--untracked-files=no"]).out.split("\n").filter((line) => line.trim() !== "").length
        const data = await graphqlRequest<RepoAdoptionsData>(repoAdoptionsQuery, { input: { projectId, limit: 20 } })
        const accepted = data.repoAdoptions.find((entry) => entry.status === "ACCEPTED")
        const lastPushed = accepted ? pushedShaOf(accepted.sourceLabel) : null
        // Never pushed: the hosted copy is what `spaceboy init` downloaded.
        const hostedBase =
            lastPushed ??
            (accepted === undefined
                ? git(dir, ["log", "HEAD", "--reverse", "--format=%H", "--grep=^Spaceboy project prj_"]).out.split("\n")[0] || null
                : null)
        let commitsAhead: number | null = null
        if (hostedBase !== null && head.startsWith(hostedBase)) {
            commitsAhead = 0
        } else if (hostedBase !== null) {
            const pushed = git(dir, ["rev-parse", "--verify", "--quiet", `${hostedBase}^{commit}`])
            if (pushed.ok && git(dir, ["merge-base", "--is-ancestor", pushed.out, "HEAD"]).ok) {
                const count = Number(git(dir, ["rev-list", "--count", `${pushed.out}..HEAD`]).out)
                commitsAhead = Number.isFinite(count) ? count : null
            }
        }
        if (commitsAhead === 0 && uncommittedChanges === 0) {
            return null
        }
        const command = `spaceboy push --project ${projectId}`
        const parts: string[] = []
        if (commitsAhead !== null && commitsAhead > 0) {
            parts.push(
                lastPushed !== null
                    ? `${commitsAhead} local commit(s) since the last push (${lastPushed}) are not hosted`
                    : `${commitsAhead} local commit(s) have never been pushed to this project`,
            )
        } else if (commitsAhead === null) {
            parts.push(
                lastPushed === null
                    ? `this checkout's HEAD (${head.slice(0, 8)}) has never been pushed to this project`
                    : `this checkout's HEAD (${head.slice(0, 8)}) is not the commit last pushed (${lastPushed})`,
            )
        }
        if (uncommittedChanges > 0) {
            parts.push(`${uncommittedChanges} uncommitted change(s) are not hosted either`)
        }
        const message =
            `Warning: ${parts.join("; ")}. deploy rebuilds what is already hosted (main), so they will NOT be in this deploy. ` +
            `To ship them: ${uncommittedChanges > 0 ? 'git add -A && git commit -m "..." && ' : ""}${command}`
        return { commitsAhead, uncommittedChanges, head, lastPushed, command, message }
    } catch {
        // Advisory only: a failed lookup never stands in the way of a deploy.
        return null
    }
}
