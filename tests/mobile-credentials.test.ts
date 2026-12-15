import { generateKeyPairSync } from "node:crypto"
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

function p8(): string {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
    return privateKey.export({ type: "pkcs8", format: "pem" }).toString()
}

const issuerId = "57246542-96fe-1a63-e053-0824d011072a"

describe("integrations apple | apple-push | firebase-push", () => {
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

    it("apple connect reads the key from the file, takes the Key ID from its name, and never prints the key", async () => {
        const key = p8()
        const keyFile = join(keyDir, "AuthKey_2X9R4HXF34.p8")
        writeFileSync(keyFile, key)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createAppleIntegrationConnection: connection("icn_new", "APPLE") })
        mockGraphql({ integrationConnections: [connection("icn_new", "APPLE")], integrationBindings: [orgDefault("APPLE", "icn_new")] })

        const exitCode = await run([
            "--json", "integrations", "apple", "connect",
            "--issuer-id", issuerId, "--team-id", "abcde12345", "--key-file", keyFile,
        ])

        expect(exitCode).toBe(0)
        const create = requestBody(2)
        expect(create.query).toContain("createAppleIntegrationConnection")
        expect(create.variables.input).toMatchObject({
            accountId: "acct_1",
            ascIssuerId: issuerId,
            ascKeyId: "2X9R4HXF34",
            appleTeamId: "ABCDE12345",
            privateKey: key.trim(),
        })
        expect(fetchMock).toHaveBeenCalledTimes(4) // already the org default: no re-bind
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toMatchObject({ provider: "APPLE", orgDefault: true, previousConnectionIds: [] })
        const keyBody = key.split("\n")[1]!
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain(keyBody)
    })

    it("apple connect makes a replacement key the organization default", async () => {
        const keyFile = join(keyDir, "AuthKey_NEWKEY1234.p8")
        writeFileSync(keyFile, p8())
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_old", "APPLE")], integrationBindings: [orgDefault("APPLE", "icn_old")] })
        mockGraphql({ createAppleIntegrationConnection: connection("icn_new", "APPLE") })
        mockGraphql({
            integrationConnections: [connection("icn_old", "APPLE"), connection("icn_new", "APPLE")],
            integrationBindings: [orgDefault("APPLE", "icn_old")],
        })
        mockGraphql({ setIntegrationBinding: orgDefault("APPLE", "icn_new") })

        const exitCode = await run([
            "integrations", "apple", "connect", "--issuer-id", issuerId, "--team-id", "ABCDE12345", "--key-file", keyFile,
        ])

        expect(exitCode).toBe(0)
        const bind = requestBody(4)
        expect(bind.query).toContain("setIntegrationBinding")
        expect(bind.variables.input).toMatchObject({
            provider: "APPLE",
            projectId: null,
            posture: null,
            connectionId: "icn_new",
        })
        expect(stderrLines.join("")).toContain("icn_old")
    })

    it("apple connect refuses a Key ID that does not match the key file, before sending anything", async () => {
        const keyFile = join(keyDir, "AuthKey_2X9R4HXF34.p8")
        writeFileSync(keyFile, p8())

        const exitCode = await run([
            "--json", "integrations", "apple", "connect",
            "--issuer-id", issuerId, "--team-id", "ABCDE12345", "--key-file", keyFile, "--key-id", "OTHERKEY12",
        ])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(JSON.parse(stdoutLines.join("")).error.message).toContain("does not match the key file")
    })

    it("apple connect refuses a file that is not a .p8 key without sending it", async () => {
        const keyFile = join(keyDir, "AuthKey_2X9R4HXF34.p8")
        writeFileSync(keyFile, "hello")

        const exitCode = await run([
            "integrations", "apple", "connect", "--issuer-id", issuerId, "--team-id", "ABCDE12345", "--key-file", keyFile,
        ])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("apple connect has no option that takes the key itself as an argument", async () => {
        const exitCode = await run([
            "integrations", "apple", "connect", "--issuer-id", issuerId, "--team-id", "ABCDE12345", "--private-key", "x",
        ])
        expect(exitCode).not.toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("apple connect turns Apple's refusal into a precise --json error code with the place to fix it", async () => {
        const keyFile = join(keyDir, "AuthKey_2X9R4HXF34.p8")
        writeFileSync(keyFile, p8())
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql(null, [
            {
                message: "App Store Connect accepted this key but its role cannot do what TestFlight builds need.",
                extensions: { code: "FAILED_PRECONDITION", appleKeyRejection: "INSUFFICIENT_ACCESS" },
            },
        ])

        const exitCode = await run([
            "--json", "integrations", "apple", "connect", "--issuer-id", issuerId, "--team-id", "ABCDE12345", "--key-file", keyFile,
        ])

        expect(exitCode).toBe(4)
        const { error } = JSON.parse(stdoutLines.join(""))
        expect(error.code).toBe("INSUFFICIENT_ACCESS")
        expect(error.action).toEqual({ kind: "open_url", value: "https://appstoreconnect.apple.com/access/integrations/api" })
    })

    it("apple status reports which connection is in use, and --verify re-checks it", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_1", "APPLE"), connection("icn_x", "STRIPE")], integrationBindings: [orgDefault("APPLE", "icn_1")] })
        mockGraphql({ verifyIntegrationConnection: connection("icn_1", "APPLE", { status: "ERROR", failureReason: "revoked" }) })

        const exitCode = await run(["--json", "integrations", "apple", "status", "--verify"])

        expect(exitCode).toBe(0)
        expect(requestBody(2).variables.input).toEqual({ accountId: "acct_1", connectionId: "icn_1" })
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.connected).toBe(false)
        expect(output.inUseConnectionId).toBe(null)
        expect(output.connections).toHaveLength(1)
        expect(output.connections[0]).toMatchObject({ id: "icn_1", status: "ERROR", orgDefault: true })
    })

    it("apple status with nothing connected names the connect command", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })

        const exitCode = await run(["--json", "integrations", "apple", "status"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.connected).toBe(false)
        expect(output.next).toContain("spaceboy integrations apple connect")
    })

    it("apple disconnect needs --yes, then removes the only connection", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_1", "APPLE")], integrationBindings: [] })

        const refused = await run(["--json", "integrations", "apple", "disconnect"])

        expect(refused).toBe(2)
        expect(JSON.parse(stdoutLines.join("")).error.action.value).toBe(
            "spaceboy integrations apple disconnect --connection icn_1 --yes",
        )

        stdoutLines = []
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_1", "APPLE")], integrationBindings: [] })
        mockGraphql({ deleteIntegrationConnection: connection("icn_1", "APPLE", { status: "REVOKED" }) })

        const exitCode = await run(["--json", "integrations", "apple", "disconnect", "--yes"])

        expect(exitCode).toBe(0)
        expect(requestBody(4).variables.input).toEqual({ accountId: "acct_1", connectionId: "icn_1" })
        expect(JSON.parse(stdoutLines.join("")).disconnected.status).toBe("REVOKED")
        // Disconnecting never touches the person's Apple team, and says so.
        expect(JSON.parse(stdoutLines.join("")).note).toContain("never revokes anything at Apple")
        expect(JSON.parse(stdoutLines.join("")).note).toContain("deleted its copies")
    })

    it("apple signing import never takes the .p12 password as an argument, and needs a terminal or --password-stdin", async () => {
        const p12Path = join(keyDir, "dist.p12")
        writeFileSync(p12Path, Buffer.from([0x30, 0x82, 0x01, 0x00]))
        const withArgument = await run(["integrations", "apple", "signing", "import", "--p12-file", p12Path, "--password", "hunter2"])
        expect(withArgument).not.toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()

        const stdinWasTty = process.stdin.isTTY
        Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true })
        try {
            const noTerminal = await run(["--json", "integrations", "apple", "signing", "import", "--p12-file", p12Path])
            expect(noTerminal).toBe(2)
            expect(stdoutLines.join("")).toContain("--password-stdin")
            expect(fetchMock).not.toHaveBeenCalled()
        } finally {
            Object.defineProperty(process.stdin, "isTTY", { value: stdinWasTty, configurable: true })
        }
    })

    it("apple signing import with --password-stdin at a terminal asks at the hidden prompt (never echoed)", async () => {
        const p12Path = join(keyDir, "dist.p12")
        writeFileSync(p12Path, Buffer.from([0x30, 0x82, 0x01, 0x00]))
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_1", "APPLE")], integrationBindings: [] })
        mockGraphql({ importAppleSigningIdentity: connection("icn_1", "APPLE") })
        const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => unknown }
        const stdinWasTty = stdin.isTTY
        const setRawModeWas = stdin.setRawMode
        const rawModes: boolean[] = []
        Object.defineProperty(stdin, "isTTY", { value: true, configurable: true })
        stdin.setRawMode = (mode: boolean) => {
            rawModes.push(mode)
            return stdin
        }
        const typed = setInterval(() => {
            if (stdin.listenerCount("data") > 0) {
                clearInterval(typed)
                stdin.emit("data", "s3cret-pass\r")
            }
        }, 5)
        try {
            const exitCode = await run(["--json", "integrations", "apple", "signing", "import", "--p12-file", p12Path, "--password-stdin"])
            expect(exitCode).toBe(0)
            expect(rawModes).toEqual([true, false])
            const body = JSON.parse(String(fetchMock.mock.calls.at(-1)![1].body)) as { variables: { input: { password: string } } }
            expect(body.variables.input.password).toBe("s3cret-pass")
            expect(stdoutLines.join("")).not.toContain("s3cret-pass")
        } finally {
            clearInterval(typed)
            Object.defineProperty(stdin, "isTTY", { value: stdinWasTty, configurable: true })
            stdin.setRawMode = setRawModeWas
        }
    })

    it("apple signing import refuses a missing .p12 before sending anything", async () => {
        const exitCode = await run(["integrations", "apple", "signing", "import", "--p12-file", join(keyDir, "missing.p12"), "--password-stdin"])
        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("apple disconnect asks which one when several are connected", async () => {
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [connection("icn_1", "APPLE"), connection("icn_2", "APPLE")], integrationBindings: [] })

        const exitCode = await run(["integrations", "apple", "disconnect", "--yes"])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("--connection")
    })

    it("apple-push connect sends the APNs key with the Key ID from the file name", async () => {
        const key = p8()
        const keyFile = join(keyDir, "AuthKey_9ABC8DEF7G.p8")
        writeFileSync(keyFile, key)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createApplePushIntegrationConnection: connection("icn_apns", "APPLE_PUSH") })
        mockGraphql({ integrationConnections: [connection("icn_apns", "APPLE_PUSH")], integrationBindings: [orgDefault("APPLE_PUSH", "icn_apns")] })

        const exitCode = await run(["integrations", "apple-push", "connect", "--team-id", "ABCDE12345", "--key-file", keyFile])

        expect(exitCode).toBe(0)
        expect(requestBody(2).variables.input).toMatchObject({ appleTeamId: "ABCDE12345", keyId: "9ABC8DEF7G", privateKey: key.trim() })
    })

    it("firebase-push connect validates the service-account JSON locally", async () => {
        const bad = join(keyDir, "sa.json")
        writeFileSync(bad, JSON.stringify({ type: "authorized_user" }))

        const refused = await run(["integrations", "firebase-push", "connect", "--service-account-file", bad])

        expect(refused).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()

        const good = join(keyDir, "good.json")
        const serviceAccount = JSON.stringify({
            type: "service_account",
            project_id: "example-push",
            client_email: "push@example-push.iam.gserviceaccount.com",
            private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
        })
        writeFileSync(good, serviceAccount)
        mockGraphql(currentUser)
        mockGraphql({ integrationConnections: [], integrationBindings: [] })
        mockGraphql({ createFirebasePushIntegrationConnection: connection("icn_fcm", "FIREBASE_PUSH") })
        mockGraphql({ integrationConnections: [connection("icn_fcm", "FIREBASE_PUSH")], integrationBindings: [orgDefault("FIREBASE_PUSH", "icn_fcm")] })

        const exitCode = await run(["integrations", "firebase-push", "connect", "--service-account-file", good])

        expect(exitCode).toBe(0)
        expect(requestBody(2).variables.input).toMatchObject({ serviceAccountJson: serviceAccount })
    })
})
