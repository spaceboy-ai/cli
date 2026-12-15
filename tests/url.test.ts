import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { publicUrlFor } from "../src/commands/url.js"
import { runCli } from "../src/program.js"

// Benchmark round 4: an agent lost 15 turns to a wrong function URL.
// `spaceboy url` prints the exact one.

let scratch: string
let stdoutLines: string[]
const fetchMock = vi.fn()
const graphqlUrl = "https://us-central1-app-dev.cloudfunctions.net/graphql__request__api"

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

describe("publicUrlFor", () => {
    it("joins a function name to the functions base, adding the export suffix to a short name", () => {
        expect(publicUrlFor("snapshots", "https://app.test", graphqlUrl)).toEqual({
            kind: "function",
            url: "https://us-central1-app-dev.cloudfunctions.net/snapshots__request__api",
        })
        expect(publicUrlFor("hooks__request__api", null, graphqlUrl).url).toBe("https://us-central1-app-dev.cloudfunctions.net/hooks__request__api")
    })

    it("joins a page path to the site address", () => {
        expect(publicUrlFor("/snapshots", "https://app.test/", graphqlUrl)).toEqual({ kind: "page", url: "https://app.test/snapshots" })
    })

    it("refuses with a next step when nothing is deployed", () => {
        expect(() => publicUrlFor("snapshots", null, null)).toThrow(/Deploy first/)
        expect(() => publicUrlFor("/x", null, graphqlUrl)).toThrow(/Deploy first/)
    })
})

describe("spaceboy url", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-url-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        stdoutLines = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdoutLines.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        vi.stubGlobal("fetch", fetchMock)
        fetchMock.mockReset()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("prints the function's URL for an environment id given with --env", async () => {
        mockGraphql({ environmentInfrastructure: { id: "i", environmentId: "env_dev", status: "READY", hostingUrl: "https://app.test", graphqlUrl } })

        const exitCode = await runCli(["node", "spaceboy", "url", "snapshots", "--env", "env_dev"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("").trim()).toBe("https://us-central1-app-dev.cloudfunctions.net/snapshots__request__api")
        const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body))
        expect(body.variables.input).toEqual({ environmentId: "env_dev" })
    })

    it("--json carries the kind and the URL", async () => {
        mockGraphql({ environmentInfrastructure: { id: "i", environmentId: "env_dev", status: "READY", hostingUrl: "https://app.test", graphqlUrl } })

        expect(await runCli(["node", "spaceboy", "--json", "url", "/snapshots", "--env", "env_dev"])).toBe(0)

        expect(JSON.parse(stdoutLines.join(""))).toEqual({ environmentId: "env_dev", kind: "page", target: "/snapshots", url: "https://app.test/snapshots" })
    })
})
