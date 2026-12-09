import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cliStateDir } from "./config.js"

/**
 * Secret-shaped preflight warnings a person has already accepted, kept in the
 * CLI's own state (~/.spaceboy/acknowledged/<projectId>.json), never in the
 * project folder (a repository must not be able to seed it) and never on the
 * server. Only `secret.*` findings whose message carries a value excerpt
 * (first/last characters and length) are remembered; every other warning
 * (trusted kernel files, binaries, length-bucketed short values) asks every
 * time because its message does not identify its content. Each key (rule,
 * path, message) stores how many occurrences were acknowledged; a report with
 * more than that asks again.
 */
export interface AckFinding {
    severity: string
    rule: string
    path: string | null
    message: string
}

type AckReport = { findings: AckFinding[]; findingsTruncated: boolean }

function stateFile(projectId: string): string {
    return join(cliStateDir(), "acknowledged", `${projectId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`)
}

export function findingFingerprint(finding: AckFinding): string {
    return createHash("sha256").update(JSON.stringify([finding.rule, finding.path ?? "", finding.message])).digest("hex")
}

/** A secret finding whose message names a value excerpt, so two different values rarely share a key. */
export function isRememberable(finding: AckFinding): boolean {
    return finding.rule.startsWith("secret.") && /\(value .*\(\d+ chars\), redacted\)/.test(finding.message)
}

export function warningFindings(report: { findings: AckFinding[] }): AckFinding[] {
    return report.findings.filter((finding) => finding.severity === "WARNING")
}

function countByKey(findings: AckFinding[]): Map<string, number> {
    const counts = new Map<string, number>()
    for (const finding of findings) {
        const key = findingFingerprint(finding)
        counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
}

function readAcknowledged(projectId: string): Record<string, number> {
    const file = stateFile(projectId)
    if (!existsSync(file)) {
        return {}
    }
    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as { counts?: Record<string, unknown> }
        const out: Record<string, number> = {}
        for (const [key, value] of Object.entries(parsed.counts ?? {})) {
            if (typeof value === "number" && Number.isInteger(value) && value > 0) {
                out[key] = value
            }
        }
        return out
    } catch {
        return {}
    }
}

export function rememberAcknowledged(projectId: string, report: AckReport): void {
    if (report.findingsTruncated) {
        return
    }
    const fresh = countByKey(warningFindings(report).filter(isRememberable))
    if (fresh.size === 0) {
        return
    }
    const counts = readAcknowledged(projectId)
    for (const [key, count] of fresh) {
        counts[key] = count
    }
    const file = stateFile(projectId)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ counts }, null, 2)}\n`)
}

/**
 * The warnings a push may pass without asking: every warning is a
 * rememberable secret finding and no key occurs more often than it did when
 * acknowledged. Undefined when anything needs asking.
 */
export function remembered(projectId: string, report: AckReport): AckFinding[] | undefined {
    if (report.findingsTruncated) {
        return undefined
    }
    const warnings = warningFindings(report)
    if (warnings.length === 0 || !warnings.every(isRememberable)) {
        return undefined
    }
    const known = readAcknowledged(projectId)
    for (const [key, count] of countByKey(warnings)) {
        if ((known[key] ?? 0) < count) {
            return undefined
        }
    }
    return warnings
}
