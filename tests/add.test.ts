import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runCli } from "../src/program.js"
import { checkSupportsFast } from "../src/pushPreflight.js"

// Benchmark round 1: agents read starter internals (AGENTS.md, TablePrefix.ts,
// JobsRegistry.ts, env.manifest.json, src/index.ts) to hand-wire each table,
// job and endpoint. `spaceboy add` runs the project's own kernel-owned
// generators (scripts/scaffold/add.mjs, tested against the starter in the
// kernel repo) and reports what they changed. These tests pin the CLI's
// half: finding the project, passing every option through, and reporting.

let scratch: string
let savedCwd: string
let stdoutLines: string[]
let stderrLines: string[]

/** A stand-in for the starter's generator: answers with the argv it got, or refuses like the real one. */
const STUB = `
const args = process.argv.slice(2)
const [kind, name] = args
if (name === "refused") {
    console.log(JSON.stringify({ ok: false, error: { message: "Table refused already exists.", exitCode: 1 } }))
    process.exit(1)
}
if (name === "Bad") {
    console.log(JSON.stringify({ ok: false, error: { message: "Table name \\"Bad\\" is not valid.", exitCode: 2 } }))
    process.exit(2)
}
console.log(JSON.stringify({
    ok: true, kind, name, dryRun: args.includes("--dry-run"), changed: true,
    files: [{ path: "firebase/functions/src/Data/TablePrefix.ts", change: "edited" }],
    summary: { args, cwd: process.cwd() }, next: ["npm run check", "spaceboy push"], usage: "Use it.", notes: ["A note."],
}))
`

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function project(withScaffold = true): string {
    const root = join(scratch, "app")
    mkdirSync(join(root, "firebase", "functions"), { recursive: true })
    writeFileSync(join(root, "kernel-contract.json"), '{"version": 15}\n')
    if (withScaffold) {
        mkdirSync(join(root, "scripts", "scaffold"), { recursive: true })
        writeFileSync(join(root, "scripts", "scaffold", "add.mjs"), STUB)
    }
    return root
}

function stdoutJson(): { summary: { args: string[]; cwd: string } } & Record<string, unknown> {
    return JSON.parse(stdoutLines.join("")) as { summary: { args: string[]; cwd: string } } & Record<string, unknown>
}

describe("spaceboy add", () => {
    beforeEach(() => {
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-add-"))
        savedCwd = process.cwd()
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        stdoutLines = []
        stderrLines = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdoutLines.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            stderrLines.push(String(chunk))
            return true
        })
    })

    afterEach(() => {
        process.chdir(savedCwd)
        vi.restoreAllMocks()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
    })

    it("add table passes every option to the project's generator, run from the project root (found from a subfolder)", async () => {
        const root = project()
        process.chdir(join(root, "firebase", "functions"))
        const exitCode = await run([
            "--json", "add", "table", "traffic_days",
            "--columns", "repo:text, day:date", "--unique", "repo,day", "--index", "day", "--index", "repo",
            "--domain", "Traffic", "--prefix", "tday", "--dry-run",
        ])
        expect(exitCode).toBe(0)
        const result = stdoutJson()
        expect(result.summary.args).toEqual([
            "table", "traffic_days",
            "--columns", "repo:text, day:date", "--unique", "repo,day", "--index", "day", "--index", "repo",
            "--domain", "Traffic", "--prefix", "tday", "--dry-run", "--json",
        ])
        expect(result.summary.cwd.endsWith(join("app"))).toBe(true)
        expect(result.dryRun).toBe(true)
    })

    it("add job, endpoint, env and migration map their options", async () => {
        process.chdir(project())
        const cases: Array<[string[], string[]]> = [
            [["job", "fetch-traffic", "--every", "1d", "--at", "03:00", "--domain", "Traffic"], ["job", "fetch-traffic", "--every", "1d", "--at", "03:00", "--domain", "Traffic"]],
            [["job", "tidy", "--cron", "0 3 * * *", "--description", "Tidies."], ["job", "tidy", "--cron", "0 3 * * *", "--description", "Tidies."]],
            [["endpoint", "traffic", "--path", "/api/**"], ["endpoint", "traffic", "--path", "/api/**"]],
            [["env", "GITHUB_TOKEN", "--secret"], ["env", "GITHUB_TOKEN", "--secret"]],
            [["env", "SITE_NAME", "--public", "--value", "Traffic"], ["env", "SITE_NAME", "--public", "--value", "Traffic"]],
            [["migration", "add_traffic_notes"], ["migration", "add_traffic_notes"]],
        ]
        for (const [args, expected] of cases) {
            stdoutLines = []
            expect(await run(["--json", "add", ...args])).toBe(0)
            expect(stdoutJson().summary.args).toEqual([...expected, "--json"])
        }
    })

    it("prints the files changed, the notes and the next command", async () => {
        process.chdir(project())
        expect(await run(["add", "env", "GITHUB_TOKEN", "--secret"])).toBe(0)
        const out = stdoutLines.join("")
        expect(out).toContain("  edited     firebase/functions/src/Data/TablePrefix.ts")
        expect(out).toContain("Note: A note.")
        expect(out).toContain("Next: npm run check\n      spaceboy push")
    })

    it("a refusal is the generator's message with its exit code (2 usage, 1 otherwise)", async () => {
        process.chdir(project())
        expect(await run(["--json", "add", "table", "Bad"])).toBe(2)
        expect(stdoutLines.join("")).toContain("is not valid")
        stdoutLines = []
        expect(await run(["--json", "add", "table", "refused"])).toBe(1)
        expect(stdoutLines.join("")).toContain("SCAFFOLD_REFUSED")
    })

    it("a starter without the generators says how to bring them in; outside a project it says where to run", async () => {
        process.chdir(project(false))
        expect(await run(["--json", "add", "table", "notes"])).toBe(1)
        const refusal = stdoutLines.join("")
        expect(refusal).toContain("SCAFFOLD_UNAVAILABLE")
        expect(refusal).toContain("spaceboy kernel refresh")
        stdoutLines = []
        const elsewhere = join(scratch, "elsewhere")
        mkdirSync(elsewhere)
        process.chdir(elsewhere)
        expect(await run(["--json", "add", "table", "notes"])).toBe(2)
        expect(stdoutLines.join("")).toContain("NOT_A_PROJECT")
    })
})

describe("push runs the starter's check with --fast", () => {
    beforeEach(() => {
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-add-"))
    })
    afterEach(() => {
        rmSync(scratch, { recursive: true, force: true })
    })

    it("only when the check is the starter's script and that script takes --fast", () => {
        mkdirSync(join(scratch, "scripts"))
        writeFileSync(join(scratch, "scripts", "check-fast.sh"), 'case "$arg" in\n    --fast) FAST=true ;;\nesac\n')
        expect(checkSupportsFast(scratch, "bash scripts/check-fast.sh")).toBe(true)
        expect(checkSupportsFast(scratch, "tsc --noEmit")).toBe(false)
        writeFileSync(join(scratch, "scripts", "check-fast.sh"), "npx tsc --noEmit\n")
        expect(checkSupportsFast(scratch, "bash scripts/check-fast.sh")).toBe(false)
    })
})
