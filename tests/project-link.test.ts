import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"

/**
 * Every project-scoped command resolves its project the same way: the
 * --project flag, else the folder's `spaceboy init` link (this folder or a
 * parent), else a usage error naming both.
 */
let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
let savedCwd: string
const fetchMock = vi.fn()

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

function lastInput(): Record<string, unknown> {
    const calls = fetchMock.mock.calls
    return JSON.parse((calls[calls.length - 1]![1] as { body: string }).body).variables.input
}

describe("project resolution from the init link", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        savedCwd = process.cwd()
        scratch = realpathSync(mkdtempSync(join(tmpdir(), "spaceboy-link-test-")))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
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
        vi.stubGlobal("fetch", fetchMock)
        fetchMock.mockReset()
    })

    afterEach(() => {
        process.chdir(savedCwd)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    function enterLinkedSubfolder(): void {
        mkdirSync(join(scratch, "app", ".spaceboy"), { recursive: true })
        writeFileSync(join(scratch, "app", ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_linked" }))
        mkdirSync(join(scratch, "app", "web"), { recursive: true })
        process.chdir(join(scratch, "app", "web"))
    }

    it.each([
        { args: ["--json", "deploys"], data: { environmentDeploys: [] } },
        { args: ["--json", "builds", "ios"], data: { iosBuilds: [] } },
        { args: ["--json", "projects", "adoption", "list"], data: { repoAdoptions: [] } },
    ])("$args.1 uses the link of the folder or a parent", async ({ args, data }) => {
        enterLinkedSubfolder()
        mockGraphql(data)

        expect(await run(args)).toBe(0)
        expect(lastInput()).toMatchObject({ projectId: "prj_linked" })
    })

    it("--project wins over the link", async () => {
        enterLinkedSubfolder()
        mockGraphql({ environmentDeploys: [] })

        expect(await run(["--json", "deploys", "--project", "prj_flag"])).toBe(0)
        expect(lastInput()).toMatchObject({ projectId: "prj_flag" })
    })

    it.each([
        { args: ["deploys"], flags: "Pass --project <projectId>" },
        { args: ["build", "ios"], flags: "Pass --project <projectId>" },
        { args: ["cicd"], flags: "Pass --project <projectId>" },
        { args: ["deploy-cancel"], flags: "Pass --deploy <deployId> or --project <projectId>" },
        { args: ["build-cancel", "ios"], flags: "Pass --build <buildId> or --project <projectId>" },
    ])("$args.0 outside a linked folder names both options and calls nothing", async ({ args, flags }) => {
        process.chdir(scratch)

        expect(await run(["--json", ...args])).toBe(2)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.message).toContain(flags)
        expect(output.error.message).toContain("spaceboy init")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("undeploy needs an explicit --target now that the project can come from the folder", async () => {
        enterLinkedSubfolder()

        expect(await run(["--json", "undeploy", "--force"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })
})
