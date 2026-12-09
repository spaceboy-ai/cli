import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { logForTerminal } from "../src/commands/deploy.js"
import { runCli } from "../src/program.js"

// Soak 6 (case E): `deploys --log` wrote the build's escape sequences to the
// owner's terminal. On a terminal they are removed (newlines and tabs stay);
// piped output and --raw keep the bytes.

const hostile = "a\u001b[31mred\u001b[0m\tb\u001b]0;title\u0007c\r\nd\u001b[2K\u001b[1Ae\u009b2Kf‮g\u0000h\n"

describe("logForTerminal", () => {
    it("on a terminal removes escape sequences and control characters, keeping newlines and tabs", () => {
        expect(logForTerminal(hostile, { tty: true, raw: false })).toBe("ared\tbc\ndefgh\n")
    })

    it("an unterminated OSC ends at its line: later lines (where the error is) still show", () => {
        expect(logForTerminal("line1\n\u001b]0;t\nline2 failure\nline3\n", { tty: true, raw: false })).toBe("line1\n\nline2 failure\nline3\n")
        expect(logForTerminal(`a\u009d${"x".repeat(2000)}`, { tty: true, raw: false })).toBe(`a${"x".repeat(1488)}`)
    })

    it("leaves the bytes untouched when not a terminal, or with --raw", () => {
        expect(logForTerminal(hostile, { tty: false, raw: false })).toBe(hostile)
        expect(logForTerminal(hostile, { tty: true, raw: true })).toBe(hostile)
    })
})

describe("deploys --deploy --log", () => {
    let scratch: string
    let stdout: string[]
    const fetchMock = vi.fn()
    const savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
    const failedDeploy = {
        id: "edp_1",
        projectId: "prj_1",
        environmentId: "env_dev",
        environmentName: "Dev",
        environmentMode: "DEVELOPMENT",
        status: "FAILED",
        stage: "BUILDING",
        resultUrl: null,
        failureReason: "The project's build failed at stage BUILDING (npm exited with status 3).",
        createdTime: "2026-12-04T06:00:00Z",
        finishedAt: "2026-12-04T06:02:00Z",
    }

    function respond(data: unknown): void {
        fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
    }

    async function runLog(args: string[], tty: boolean): Promise<string> {
        Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true })
        respond({ environmentDeployById: failedDeploy })
        respond({ environmentDeployById: { id: "edp_1", status: "FAILED", failureReason: failedDeploy.failureReason, buildLog: hostile } })
        expect(await runCli(["node", "spaceboy", "deploys", "--deploy", "edp_1", "--log", ...args])).toBe(0)
        return stdout.join("")
    }

    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-deploy-log-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        process.env["NO_COLOR"] = "1"
        stdout = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdout.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        vi.stubGlobal("fetch", fetchMock)
        fetchMock.mockReset()
    })

    afterEach(() => {
        if (savedIsTTY) Object.defineProperty(process.stdout, "isTTY", savedIsTTY)
        else delete (process.stdout as { isTTY?: boolean }).isTTY
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
        delete process.env["NO_COLOR"]
    })

    it("on a terminal prints the log without escape sequences", async () => {
        const out = await runLog([], true)
        expect(out).toContain("ared\tbc\ndefgh")
        expect(out).not.toMatch(/[\u001b\u0007\r\u009b‮\u0000]/)
    })

    it("piped, prints the log's bytes as stored", async () => {
        expect(await runLog([], false)).toContain(hostile)
    })

    it("with --raw on a terminal, prints the log's bytes as stored", async () => {
        expect(await runLog(["--raw"], true)).toContain(hostile)
    })
})
