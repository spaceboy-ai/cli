import { mkdtempSync, rmSync } from "node:fs"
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

/** Pipes `text` as stdin (not a terminal), like `printf %s "$KEY" | spaceboy ...`. */
function pipeStdin(text: string): void {
    Object.defineProperty(process, "stdin", { value: Readable.from([Buffer.from(text)]), configurable: true })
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

const secretKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWx9876"].join("_")

function stripe(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        provider: "STRIPE",
        label: `Acme ${id}`,
        status: "CONNECTED",
        detail: "Key ending in 9876",
        failureReason: null,
        verifiedAt: "2026-11-25T10:00:00Z",
        createdTime: "2026-11-25T10:00:00Z",
        stripeLivemode: true,
        ...overrides,
    }
}

function binding(connectionId: string, projectId: string | null = null, posture: string | null = null): Record<string, unknown> {
    return { id: `ibd_${connectionId}_${projectId ?? "any"}`, provider: "STRIPE", projectId, posture, connectionId }
}

describe("integrations stripe", () => {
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

    it("connect reads the key from stdin, sends it to the existing Stripe mutation, and never prints it", async () => {
        pipeStdin(`${secretKey}\n`)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createStripeIntegrationConnection: stripe("icn_new") })
        mockGraphql({ integrationConnections: [stripe("icn_new")], integrationBindings: [binding("icn_new")] })

        const exitCode = await run(["--json", "integrations", "stripe", "connect", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        const create = requestBody(2)
        expect(create.query).toContain("createStripeIntegrationConnection")
        expect(create.variables.input).toMatchObject({ accountId: "acct_1", secretKey, label: null })
        // The first connection is the org default the project already follows: no extra binding.
        expect(fetchMock).toHaveBeenCalledTimes(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toMatchObject({
            provider: "STRIPE",
            connection: { id: "icn_new", detail: "Key ending in 9876" },
            livemode: true,
            routedTo: { projectId: null, posture: null },
            previousConnectionIds: [],
        })
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain(secretKey)
    })

    it("connect refuses to replace the key production uses without --replace (non-interactive), sending nothing", async () => {
        pipeStdin(secretKey)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [stripe("icn_old")], integrationBindings: [binding("icn_old")] })

        const exitCode = await run(["--json", "integrations", "stripe", "connect", "--project", "prj_1"])

        expect(exitCode).toBe(2)
        const error = JSON.parse(stdoutLines.join("")).error
        expect(error.message).toContain("icn_old")
        expect(error.message).toContain("--replace")
        const queries = fetchMock.mock.calls.map((call) => String((call[1] as { body: string }).body))
        expect(queries.some((query) => query.includes("createStripeIntegrationConnection"))).toBe(false)
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain(secretKey)
    })

    it("connect refuses a test-mode key for production unless --allow-test-key-in-production, and says what customers would see", async () => {
        const testKey = ["sk", "test", "51AbCdEfGhIjKlMnOpQrStUvWx1234"].join("_")
        pipeStdin(testKey)

        expect(await run(["integrations", "stripe", "connect", "--project", "prj_1"])).toBe(2)
        const said = stderrLines.join("")
        expect(said).toContain("--allow-test-key-in-production")
        expect(said).toMatch(/test-mode/i)
        expect(said).toMatch(/real payment/i)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(said).not.toContain(testKey)

        stderrLines = []
        stdoutLines = []
        pipeStdin(testKey)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createStripeIntegrationConnection: stripe("icn_test", { stripeLivemode: false }) })
        mockGraphql({ integrationConnections: [stripe("icn_test", { stripeLivemode: false })], integrationBindings: [binding("icn_test")] })
        expect(await run(["integrations", "stripe", "connect", "--project", "prj_1", "--allow-test-key-in-production"])).toBe(0)
        expect(stderrLines.join("")).toMatch(/real payment/i)
    })

    it("connect routes a replacement key to the project when the org default points elsewhere", async () => {
        pipeStdin(secretKey)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [stripe("icn_old")], integrationBindings: [binding("icn_old")] })
        mockGraphql({ createStripeIntegrationConnection: stripe("icn_new") })
        mockGraphql({ integrationConnections: [stripe("icn_old"), stripe("icn_new")], integrationBindings: [binding("icn_old")] })
        mockGraphql({ setIntegrationBinding: binding("icn_new", "prj_1") })

        const exitCode = await run(["--json", "integrations", "stripe", "connect", "--project", "prj_1", "--replace"])

        expect(exitCode).toBe(0)
        expect(requestBody(4).variables.input).toMatchObject({
            accountId: "acct_1",
            provider: "STRIPE",
            projectId: "prj_1",
            posture: null,
            connectionId: "icn_new",
        })
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.routedTo).toEqual({ projectId: "prj_1", posture: null })
        expect(output.previousConnectionIds).toEqual(["icn_old"])
        expect(output.replaced).toMatchObject({ id: "icn_old" })
        expect(stderrLines.join("")).toContain("keep the old key until the next deploy")
    })

    // Key-shaped strings are assembled at run time so no fixture holds a
    // provider-key literal.
    const runtimeKey = (mode: "live" | "test"): string => ["sk", mode, `51${"Dv".repeat(10)}4242`].join("_")

    it("connect --development sends a test key as development-only for the project, without touching production routing", async () => {
        const testKey = runtimeKey("test")
        pipeStdin(testKey)
        mockGraphql(currentUser)
        mockGraphql({
            createStripeIntegrationConnection: stripe("icn_dev", { stripeLivemode: false, stripeDevelopmentOnly: true }),
        })

        const exitCode = await run(["--json", "integrations", "stripe", "connect", "--development", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        // No production lookup, no replace question, no client-side binding:
        // the server stores it development-only and routes it to DEV.
        expect(fetchMock).toHaveBeenCalledTimes(2)
        const create = requestBody(1)
        expect(create.query).toContain("stripeDevelopmentOnly")
        expect(create.variables.input).toMatchObject({
            accountId: "acct_1",
            secretKey: testKey,
            developmentOnly: true,
            projectId: "prj_1",
        })
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toMatchObject({
            developmentOnly: true,
            livemode: false,
            routedTo: { projectId: "prj_1", posture: "DEV" },
            next: "spaceboy deploy --project prj_1 --target development",
        })
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain(testKey)
    })

    it("connect --development says what was connected, and names projects whose own key still wins on development", async () => {
        pipeStdin(runtimeKey("test"))
        mockGraphql(currentUser)
        mockGraphql({
            createStripeIntegrationConnection: stripe("icn_dev", { stripeLivemode: false, stripeDevelopmentOnly: true }),
        })
        mockGraphql({
            integrationConnections: [
                stripe("icn_dev", { stripeLivemode: false, stripeDevelopmentOnly: true }),
                stripe("icn_live"),
            ],
            integrationBindings: [binding("icn_dev", null, "DEV"), binding("icn_live", "prj_9")],
        })

        const exitCode = await run(["integrations", "stripe", "connect", "--development"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("") + stderrLines.join("")
        expect(output).toContain("for development only, for projects in this organization without a Stripe key of their own")
        expect(output).not.toContain("every project in the organization")
        expect(output).toContain("development deploys of prj_9 keep using")
    })

    it("connect --development refuses a live key before anything is sent", async () => {
        const liveKey = runtimeKey("live")
        pipeStdin(liveKey)

        expect(await run(["integrations", "stripe", "connect", "--development", "--project", "prj_1"])).toBe(2)
        const said = stderrLines.join("")
        expect(said).toMatch(/test-mode keys only/)
        expect(said).toContain("spaceboy integrations stripe connect --project prj_1")
        expect(said).not.toContain(liveKey)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("connect --development refuses the production-only flags", async () => {
        pipeStdin(runtimeKey("test"))
        expect(
            await run(["integrations", "stripe", "connect", "--development", "--allow-test-key-in-production", "--project", "prj_1"]),
        ).toBe(2)
        expect(stderrLines.join("")).toContain("never touches production")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("the test-key refusal for production names the development command", async () => {
        pipeStdin(runtimeKey("test"))
        expect(await run(["integrations", "stripe", "connect", "--project", "prj_1"])).toBe(2)
        expect(stderrLines.join("")).toContain("spaceboy integrations stripe connect --development --project prj_1")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("connect has no option that takes the key itself as an argument", async () => {
        for (const flag of ["--key", "--secret-key", "--value"]) {
            const exitCode = await run(["integrations", "stripe", "connect", flag, secretKey])
            expect(exitCode).not.toBe(0)
        }
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain(secretKey)
    })

    it("connect refuses something that is not a Stripe secret key without sending or echoing it", async () => {
        const publishable = "pk_live_51AbCdEfGhIjKlMnOp"
        pipeStdin(publishable)

        const exitCode = await run(["--json", "integrations", "stripe", "connect", "--project", "prj_1"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain(publishable)
    })

    it("connect refuses empty stdin", async () => {
        pipeStdin("")
        expect(await run(["integrations", "stripe", "connect"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("connect passes Stripe's refusal through with the key redacted", async () => {
        pipeStdin(secretKey)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql(undefined, [
            { message: `Invalid API Key provided: ${secretKey}`, extensions: { code: "FAILED_PRECONDITION", echoed: secretKey } },
        ])

        const exitCode = await run(["--json", "integrations", "stripe", "connect", "--project", "prj_1"])

        expect(exitCode).not.toBe(0)
        const said = stdoutLines.join("") + stderrLines.join("")
        expect(said).toContain("Invalid API Key provided")
        expect(said).not.toContain(secretKey)
    })

    it("status says which key the project's production deploys use, with no secret material", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            integrationConnections: [stripe("icn_1"), stripe("icn_2", { stripeLivemode: false })],
            integrationBindings: [binding("icn_1"), binding("icn_2", "prj_1", "PROD")],
        })

        const exitCode = await run(["--json", "integrations", "stripe", "status", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toMatchObject({
            provider: "STRIPE",
            connected: true,
            project: {
                projectId: "prj_1",
                productionConnectionId: "icn_2",
                productionLivemode: false,
                // DEV falls through to the organization default.
                developmentConnectionId: "icn_1",
                developmentLivemode: true,
            },
        })
        expect(output.next).toBeUndefined()
        expect(output.connections.map((row: { id: string; orgDefault: boolean }) => [row.id, row.orgDefault])).toEqual([
            ["icn_1", true],
            ["icn_2", false],
        ])
    })

    it("status with nothing connected names the connect command for the project", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })

        const exitCode = await run(["--json", "integrations", "stripe", "status", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.connected).toBe(false)
        expect(output.project.productionConnectionId).toBeNull()
        expect(output.next).toBe("spaceboy integrations stripe connect --project prj_1")
    })

    it("disconnect needs --yes, then removes the only connection", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [stripe("icn_1")], integrationBindings: [] })

        expect(await run(["--json", "integrations", "stripe", "disconnect"])).toBe(2)
        expect(JSON.parse(stdoutLines.join("")).error.action.value).toBe(
            "spaceboy integrations stripe disconnect --connection icn_1 --yes",
        )

        stdoutLines = []
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [stripe("icn_1")], integrationBindings: [] })
        mockGraphql({ deleteIntegrationConnection: stripe("icn_1", { status: "REVOKED" }) })

        expect(await run(["--json", "integrations", "stripe", "disconnect", "--yes"])).toBe(0)
        expect(requestBody(4).variables.input).toEqual({ accountId: "acct_1", connectionId: "icn_1" })
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ provider: "STRIPE", disconnected: { status: "REVOKED" } })
    })
})
