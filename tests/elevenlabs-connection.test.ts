import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"

let configDir: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin")!

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({
        status: 200,
        headers: new Headers(),
        json: async () => ({ data, errors }),
    })
}

function requestBody(callIndex: number): { query: string; variables: { input: Record<string, unknown> } } {
    return JSON.parse(fetchMock.mock.calls[callIndex]![1].body as string)
}

function pipeStdin(text: string): void {
    Object.defineProperty(process, "stdin", { value: Readable.from([Buffer.from(text)]), configurable: true })
}

function printed(): string {
    return stdoutLines.join("") + stderrLines.join("")
}

const account = {
    id: "acct_1",
    name: "Acme",
    slug: "acme",
    planCode: "FREE",
    billingStatus: "ACTIVE",
    projectCount: 1,
    maxProjects: 3,
    canUseApi: true,
    paidSiteQuantity: 0,
    paidAppQuantity: 1,
}
const currentUser = {
    currentUser: { id: "usr_1", email: "a@example.com", username: "a", accounts: [account], currentAccount: account },
}

// Built at runtime so no key-shaped literal sits in the fixture.
const apiKey = ["sk", "fixture0000000000000000000x9z1"].join("_")

function connection(id: string): Record<string, unknown> {
    return {
        id,
        provider: "ELEVENLABS",
        label: `ElevenLabs key …x9z1`,
        status: "CONNECTED",
        detail: "Key ending in x9z1",
        failureReason: null,
        verifiedAt: null,
        createdTime: "2026-12-02T10:00:00Z",
    }
}

function binding(connectionId: string, projectId: string | null = null): Record<string, unknown> {
    return { id: `ibd_${connectionId}`, provider: "ELEVENLABS", projectId, posture: null, connectionId }
}

describe("integrations elevenlabs", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-test-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(configDir, "config.json")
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
        Object.defineProperty(process, "stdin", originalStdin)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(configDir, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("connect reads the key from stdin, sends it to the ElevenLabs mutation, and never prints it", async () => {
        pipeStdin(`${apiKey}\n`)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createElevenLabsIntegrationConnection: connection("icn_new") })
        mockGraphql({ integrationConnections: [connection("icn_new")], integrationBindings: [binding("icn_new")] })

        const exitCode = await run(["--json", "integrations", "elevenlabs", "connect"])

        expect(exitCode).toBe(0)
        const create = requestBody(2)
        expect(create.query).toContain("createElevenLabsIntegrationConnection")
        expect(create.variables.input).toMatchObject({ accountId: "acct_1", apiKey, label: null })
        // The server already bound the first connection as the org default.
        expect(fetchMock).toHaveBeenCalledTimes(4)
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({
            provider: "ELEVENLABS",
            connection: { id: "icn_new" },
            orgDefault: true,
            previousConnectionIds: [],
        })
        expect(printed()).not.toContain(apiKey)
    })

    it("connect reads --key-file and makes a replacement key the organization default", async () => {
        const keyDir = mkdtempSync(join(tmpdir(), "spaceboy-key-"))
        const keyFile = join(keyDir, "elevenlabs.key")
        writeFileSync(keyFile, `${apiKey}\n`)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_old")], integrationBindings: [binding("icn_old")] })
        mockGraphql({ createElevenLabsIntegrationConnection: connection("icn_new") })
        mockGraphql({
            integrationConnections: [connection("icn_old"), connection("icn_new")],
            integrationBindings: [binding("icn_old")],
        })
        mockGraphql({ setIntegrationBinding: binding("icn_new") })

        try {
            const exitCode = await run(["integrations", "elevenlabs", "connect", "--key-file", keyFile])
            expect(exitCode).toBe(0)
        } finally {
            rmSync(keyDir, { recursive: true, force: true })
        }
        expect(requestBody(2).variables.input).toMatchObject({ apiKey })
        expect(requestBody(4).variables.input).toMatchObject({
            provider: "ELEVENLABS",
            projectId: null,
            posture: null,
            connectionId: "icn_new",
        })
        expect(stderrLines.join("")).toContain("icn_old")
        expect(printed()).not.toContain(apiKey)
    })

    it("connect refuses a non-ElevenLabs key before sending anything, without echoing it", async () => {
        const openAiShaped = ["sk", "fixture0000000000000000000x9z1"].join("-")
        pipeStdin(openAiShaped)

        expect(await run(["integrations", "elevenlabs", "connect"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain("not an ElevenLabs API key")
        expect(printed()).not.toContain(openAiShaped)
    })

    it("connect redacts the key from a server error", async () => {
        pipeStdin(apiKey)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql(null, [{ message: `rejected ${apiKey}`, extensions: { code: "INVALID_ARGUMENT" } }])

        expect(await run(["integrations", "elevenlabs", "connect"])).not.toBe(0)
        expect(printed()).toContain("[redacted]")
        expect(printed()).not.toContain(apiKey)
    })

    it("connect has no option that takes the key itself as an argument", async () => {
        for (const flag of ["--key", "--api-key", "--value"]) {
            expect(await run(["integrations", "elevenlabs", "connect", flag, apiKey])).not.toBe(0)
        }
        expect(fetchMock).not.toHaveBeenCalled()
        expect(printed()).not.toContain(apiKey)
    })

    it("status says the gateway is used when nothing is connected, and names the connect command", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })

        expect(await run(["--json", "integrations", "elevenlabs", "status"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({
            provider: "ELEVENLABS",
            connected: false,
            inUseConnectionId: null,
            next: "spaceboy integrations elevenlabs connect",
        })
    })

    it("disconnect needs --yes, then deletes the connection", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_1")], integrationBindings: [binding("icn_1")] })
        expect(await run(["integrations", "elevenlabs", "disconnect"])).toBe(2)
        expect(stderrLines.join("")).toContain("--yes")

        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_1")], integrationBindings: [binding("icn_1")] })
        mockGraphql({ deleteIntegrationConnection: connection("icn_1") })
        expect(await run(["--json", "integrations", "elevenlabs", "disconnect", "--yes"])).toBe(0)
        const deleteCall = fetchMock.mock.calls.findIndex((call) =>
            String((call[1] as { body: string }).body).includes("deleteIntegrationConnection"),
        )
        expect(requestBody(deleteCall).variables.input).toEqual({ accountId: "acct_1", connectionId: "icn_1" })
    })
})
