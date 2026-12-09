import { apiRequestTimeouts, graphqlRequest } from "./client.js"
import { CicdHealthData, cicdHealthQuery } from "./operations.js"

/** The project's CI verdict on its default branch, as `spaceboy cicd` reports it. */
export interface MainChecks {
    status: "HEALTHY" | "ATTENTION" | "FAILING" | "NO_DATA"
    detail: string | null
    url: string | null
}

/**
 * Best-effort read of the CI run on main (cicdHealth's ci_run check).
 * Returns null when it cannot be read: callers use it to warn early, never
 * to decide; the server's deploy gate decides.
 */
export async function readMainChecks(projectId: string): Promise<MainChecks | null> {
    try {
        const data = await graphqlRequest<CicdHealthData>(cicdHealthQuery, { input: { projectId } }, { timeoutMs: apiRequestTimeouts.statusMs })
        const check = data.cicdHealth.groups
            .find((group) => group.id === "ci")
            ?.checks.find((entry) => entry.id === "ci_run")
        if (!check) {
            return null
        }
        return { status: check.status, detail: check.detail ?? null, url: check.url ?? null }
    } catch {
        return null
    }
}

/** One line for a human: "Checks on main are red (url): detail". */
export function describeMainChecks(checks: MainChecks): string {
    const where = checks.url ? ` (${checks.url})` : ""
    const detail = checks.detail ? `: ${checks.detail}` : ""
    switch (checks.status) {
        case "FAILING":
            return `Checks on main are red${where}${detail}`
        case "HEALTHY":
            return `Checks on main are green${where}${detail}`
        default:
            return `Checks on main have no verdict yet${where}${detail}`
    }
}
