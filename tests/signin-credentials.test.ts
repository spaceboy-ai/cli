import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"

let configDir: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()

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

function connection(id: string, provider: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        provider,
        label: `Label ${id}`,
        status: "CONNECTED",
        detail: "ABCDE12345",
        failureReason: null,
        verifiedAt: "2026-11-25T10:00:00Z",
        createdTime: "2026-11-25T10:00:00Z",
        ...overrides,
    }
}

function orgDefault(provider: string, connectionId: string): Record<string, unknown> {
    return { id: `ibd_${connectionId}`, provider, projectId: null, posture: null, connectionId }
}

describe("integrations signin <method>", () => {
    let keyDir: string

    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-test-"))
        keyDir = mkdtempSync(join(tmpdir(), "spaceboy-keys-test-"))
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
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(configDir, { recursive: true, force: true })
        rmSync(keyDir, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("signin google connect reads the secret from a file, sends it once, and never prints it", async () => {
        const secretFile = join(keyDir, "google-secret.txt")
        writeFileSync(secretFile, "test-google-client-secret\n")
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createGoogleSigninIntegrationConnection: connection("icn_g", "GOOGLE_SIGNIN") })
        mockGraphql({
            integrationConnections: [connection("icn_g", "GOOGLE_SIGNIN")],
            integrationBindings: [orgDefault("GOOGLE_SIGNIN", "icn_g")],
        })

        const exitCode = await run([
            "--json", "integrations", "signin", "google", "connect",
            "--client-id", "123-abc.apps.googleusercontent.com", "--client-secret-file", secretFile,
        ])

        expect(exitCode).toBe(0)
        const create = requestBody(2)
        expect(create.query).toContain("createGoogleSigninIntegrationConnection")
        expect(create.variables.input).toMatchObject({
            accountId: "acct_1",
            clientId: "123-abc.apps.googleusercontent.com",
            clientSecret: "test-google-client-secret",
        })
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ provider: "GOOGLE_SIGNIN", orgDefault: true })
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain("test-google-client-secret")
    })

    it("signin github connect uses the standard OAuth connection with its provider", async () => {
        const secretFile = join(keyDir, "github-secret.txt")
        writeFileSync(secretFile, "test-github-client-secret")
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createOAuthSigninIntegrationConnection: connection("icn_gh", "GITHUB_SIGNIN") })
        mockGraphql({
            integrationConnections: [connection("icn_gh", "GITHUB_SIGNIN")],
            integrationBindings: [orgDefault("GITHUB_SIGNIN", "icn_gh")],
        })

        const exitCode = await run([
            "integrations", "signin", "github", "connect", "--client-id", "Iv1.abc123", "--client-secret-file", secretFile,
        ])

        expect(exitCode).toBe(0)
        const create = requestBody(2)
        expect(create.query).toContain("createOAuthSigninIntegrationConnection")
        expect(create.variables.input).toMatchObject({ provider: "GITHUB_SIGNIN", clientId: "Iv1.abc123" })
    })

    it("signin google connect refuses a client id that is not a Google OAuth client id, before sending anything", async () => {
        const secretFile = join(keyDir, "google-secret.txt")
        writeFileSync(secretFile, "test-google-client-secret")

        const exitCode = await run([
            "integrations", "signin", "google", "connect", "--client-id", "not-a-google-id", "--client-secret-file", secretFile,
        ])

        expect(exitCode).not.toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain(".apps.googleusercontent.com")
    })
    it("signin google connect redacts the secret if a server error echoes it", async () => {
        const secretFile = join(keyDir, "google-secret.txt")
        writeFileSync(secretFile, "test-google-client-secret")
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql(null, [{ message: "bad client secret test-google-client-secret", extensions: { code: "BAD_USER_INPUT" } }])

        const exitCode = await run([
            "integrations", "signin", "google", "connect",
            "--client-id", "123-abc.apps.googleusercontent.com", "--client-secret-file", secretFile,
        ])

        expect(exitCode).not.toBe(0)
        const output = stdoutLines.join("") + stderrLines.join("")
        expect(output).not.toContain("test-google-client-secret")
        expect(output).toContain("[redacted]")
    })

    it("signin github status with nothing connected says development works through Spaceboy's shared client", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })

        const exitCode = await run(["--json", "integrations", "signin", "github", "status"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.connected).toBe(false)
        expect(output.development).toContain("Spaceboy's shared development client")
        expect(output.development).toContain("authScopes")
        expect(output.next).toContain("spaceboy integrations signin github connect")
    })

    it("signin discord status offers no development fallback", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })

        const exitCode = await run(["--json", "integrations", "signin", "discord", "status"])

        expect(exitCode).toBe(0)
        expect(JSON.parse(stdoutLines.join("")).development).toBeUndefined()
    })

    it("signin github disconnect warns that the next production deploy will be refused", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            integrationConnections: [connection("icn_gh", "GITHUB_SIGNIN")],
            integrationBindings: [orgDefault("GITHUB_SIGNIN", "icn_gh")],
        })
        mockGraphql({ deleteIntegrationConnection: connection("icn_gh", "GITHUB_SIGNIN") })

        const exitCode = await run(["integrations", "signin", "github", "disconnect", "--yes"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("") + stderrLines.join("")
        expect(output).toContain("next production deploy will be refused")
        expect(output).toContain("does not take effect in deployed apps until they are redeployed")
    })

    it("signin google disconnect --json says the change takes effect at the next deploy", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            integrationConnections: [connection("icn_g", "GOOGLE_SIGNIN")],
            integrationBindings: [orgDefault("GOOGLE_SIGNIN", "icn_g")],
        })
        mockGraphql({ deleteIntegrationConnection: connection("icn_g", "GOOGLE_SIGNIN") })

        const exitCode = await run(["--json", "integrations", "signin", "google", "disconnect", "--yes"])

        expect(exitCode).toBe(0)
        const payload = JSON.parse(stdoutLines.join("")) as { takesEffect?: string; note?: string }
        expect(payload.takesEffect).toBe("next_deploy")
        expect(payload.note).toContain("until they are redeployed")
    })
})
