import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { buildProgram, runCli } from "../src/program.js"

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

function stdoutJson(): Record<string, unknown> {
    return JSON.parse(stdoutLines.join("")) as Record<string, unknown>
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

function attachment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: "cat_1",
        name: "maps",
        projectId: "prj_ride",
        projectName: "Ride",
        environmentId: "env_dev",
        environmentName: "Development",
        environmentTarget: "DEVELOPMENT",
        mode: "TEST",
        scopes: ["read", "write"],
        dailyCallLimit: 25000,
        policyVersion: 1,
        standing: "ACTIVE",
        attachedVia: "AGENT",
        attachedBy: "agent login of owner@example.com",
        attachedTime: "2026-12-01T10:00:00Z",
        lastCheckTime: null,
        lastCheckResult: null,
        ...overrides,
    }
}

const liveRefusal = {
    code: "LIVE_NOT_ALLOWED",
    message: "Agents may use maps in test mode only. Production needs live mode allowed for this project.",
    name: "maps",
    projectId: "prj_ride",
    environmentId: "env_prod",
    url: "https://spaceboy.ai/console/connections?org=acme&edit=maps&refusal=cev_sample",
    nextCommand: "spaceboy connections attach maps --project prj_ride --env production",
    continue: "The app keeps working in development. Nothing is waiting on a person.",
}

describe("connections commands", () => {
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
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(configDir, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
    })

    it("attaches with no person and prints one JSON value", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            attachConnection: {
                results: [{ outcome: "ATTACHED", environmentId: "env_dev", environmentName: "Development", mode: "TEST", attachment: attachment(), refusal: null }],
            },
        })
        const exitCode = await run(["--json", "connections", "attach", "maps", "--project", "prj_ride"])
        expect(exitCode).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", name: "maps", projectId: "prj_ride", target: "DEVELOPMENT", environmentId: null })
        expect(stdoutJson()).toEqual({
            results: [
                {
                    event: "attached",
                    name: "maps",
                    project: "prj_ride",
                    environment: "env_dev",
                    environmentName: "Development",
                    mode: "test",
                    limit: "25000 calls/day",
                    policyVersion: 1,
                    attachment: "cat_1",
                },
            ],
        })
    })

    it("exits 4 with the refusal's code, url and next command when the policy does not allow it", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            attachConnection: {
                results: [{ outcome: "REFUSED", environmentId: "env_prod", environmentName: "Production", mode: "LIVE", attachment: null, refusal: liveRefusal }],
            },
        })
        const exitCode = await run(["--json", "connections", "attach", "maps", "--project", "prj_ride", "--env", "production"])
        expect(exitCode).toBe(4)
        expect(requestBody(1).variables.input).toMatchObject({ target: "PRODUCTION" })
        const error = stdoutJson()["error"] as Record<string, unknown>
        expect(error["code"]).toBe("LIVE_NOT_ALLOWED")
        expect(error["exitCode"]).toBe(4)
        expect(error["action"]).toEqual({ kind: "open_url", value: liveRefusal.url })
        expect((error["details"] as { refusal: Record<string, unknown> }).refusal).toEqual({
            code: "LIVE_NOT_ALLOWED",
            name: "maps",
            for: "prj_ride",
            message: liveRefusal.message,
            url: liveRefusal.url,
            next_command: liveRefusal.nextCommand,
            continue: liveRefusal.continue,
        })
    })

    it("turns a server-side connections refusal (PERSON_REQUIRED, not enabled) into exit 4 with its code", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, [
            {
                message: "Connections are not available on this platform yet.",
                extensions: { code: "FAILED_PRECONDITION", connectionRefusal: { code: "CONNECTIONS_NOT_ENABLED" } },
            },
        ])
        const exitCode = await run(["--json", "connections", "revoke", "maps", "--yes"])
        expect(exitCode).toBe(4)
        expect((stdoutJson()["error"] as Record<string, unknown>)["code"]).toBe("CONNECTIONS_NOT_ENABLED")
    })

    describe("with the platform's connections switch off (the default on dev and production)", () => {
        const notEnabled = [
            {
                message: "Connections are not available on this platform yet.",
                extensions: { code: "FAILED_PRECONDITION", connectionRefusal: { code: "CONNECTIONS_NOT_ENABLED" } },
            },
        ]

        it.each([
            ["attach", ["connections", "attach", "maps", "--project", "prj_ride"]],
            ["detach", ["connections", "detach", "maps", "--project", "prj_ride"]],
            ["check", ["connections", "check", "maps"]],
            ["revoke", ["connections", "revoke", "maps", "--yes"]],
            ["audit", ["connections", "audit"]],
        ])("%s refuses with CONNECTIONS_NOT_ENABLED and exit 4", async (_name, args) => {
            mockGraphql(currentUser)
            mockGraphql(null, notEnabled)
            const exitCode = await run(["--json", ...args])
            expect(exitCode).toBe(4)
            expect((stdoutJson()["error"] as Record<string, unknown>)["code"]).toBe("CONNECTIONS_NOT_ENABLED")
        })

        it("list says the feature is off (JSON and text), with nothing listed", async () => {
            mockGraphql(currentUser)
            mockGraphql({ connections: { enabled: false, authorisations: [], attachments: [] } })
            expect(await run(["--json", "connections", "list"])).toBe(0)
            expect(stdoutJson()).toEqual({ enabled: false, connections: [], attachments: [] })
            stdoutLines = []
            mockGraphql(currentUser)
            mockGraphql({ connections: { enabled: false, authorisations: [], attachments: [] } })
            expect(await run(["connections", "list"])).toBe(0)
            expect(stdoutLines.join("")).toContain("Connections are not available on this platform yet.")
        })
    })

    it("refuses revoke without --yes, without calling the API", async () => {
        const exitCode = await run(["--json", "connections", "revoke", "maps"])
        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect((stdoutJson()["error"] as Record<string, unknown>)["message"]).toContain("--yes")
    })

    it("lists connections with their policy and fingerprints only", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            connections: {
                enabled: true,
                authorisations: [
                    {
                        id: "cau_1",
                        name: "maps",
                        label: "Map tiles",
                        providerType: "pasted_key",
                        baseUrlTest: "https://maps.example.test",
                        baseUrlLive: "https://maps.example.test",
                        credentialPlacement: "AUTHORIZATION_BEARER",
                        credentialName: null,
                        state: "ACTIVE",
                        policy: { version: 1, liveAllowed: false, projectScope: "ANY", projectIds: [], liveProjectScope: "LIST", liveProjectIds: [], scopes: ["read"], dailyCallLimit: 25000, attachers: "AGENTS_AND_PEOPLE", expiresAt: null },
                        credentials: [{ mode: "TEST", fingerprint: "a1b2c3d4", writtenTime: "2026-12-01T09:00:00Z", writtenBy: "owner@example.com" }],
                        activeAttachmentCount: 1,
                        createdBy: "owner@example.com",
                        createdTime: "2026-12-01T09:00:00Z",
                        revokedTime: null,
                    },
                ],
                attachments: [attachment()],
            },
        })
        const exitCode = await run(["--json", "connections", "list"])
        expect(exitCode).toBe(0)
        const output = stdoutJson() as { enabled: boolean; connections: Record<string, unknown>[]; attachments: Record<string, unknown>[] }
        expect(output.enabled).toBe(true)
        expect(output.connections[0]).toMatchObject({
            name: "maps",
            keys: [{ mode: "test", fingerprint: "a1b2c3d4", written: "2026-12-01T09:00:00Z", by: "owner@example.com" }],
            policy: { modes: ["test"], projects: "any", liveProjects: [], attachers: "agents and people", dailyCallLimit: 25000 },
            by: "owner@example.com, 2026-12-01",
        })
        expect(output.attachments[0]).toMatchObject({ name: "maps", mode: "test", standing: "active" })
    })

    it("exits 1 from check when an attachment is not ok", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            checkConnections: [
                { result: "ok", detail: "fine", providerCall: "not_available_until_relay", attachment: attachment() },
                { result: "revoked", detail: "The connection was revoked.", providerCall: "not_available_until_relay", attachment: attachment({ environmentId: "env_2", environmentName: "Preview" }) },
            ],
        })
        const exitCode = await run(["--json", "connections", "check", "maps"])
        expect(exitCode).toBe(1)
        const error = stdoutJson()["error"] as { code: string; details: { results: { key: string }[] } }
        expect(error.code).toBe("CONNECTION_CHECK_FAILED")
        expect(error.details.results.map((result) => result.key)).toEqual(["ok", "revoked"])
    })

    it("prints the record with details parsed", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            connectionAudit: [
                { id: "cev_1", time: "2026-12-01T10:00:00Z", action: "attachment.created", actorType: "AGENT", actorUserId: "usr_1", actorApiKeyId: "apk_1", authorisationId: "cau_1", name: "maps", attachmentId: "cat_1", projectId: "prj_ride", environmentId: "env_dev", policyVersion: 1, mode: "TEST", credentialFingerprint: null, detail: "{\"scopes\":[\"read\"]}" },
            ],
        })
        const exitCode = await run(["--json", "connections", "audit", "--name", "maps", "--limit", "10"])
        expect(exitCode).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", name: "maps", projectId: null, limit: 10 })
        expect((stdoutJson() as { events: { detail: unknown }[] }).events[0]!.detail).toEqual({ scopes: ["read"] })
    })

    it("has no flag that takes a key", () => {
        const connections = buildProgram().commands.find((command) => command.name() === "connections")!
        expect(connections.commands.map((command) => command.name()).sort()).toEqual(["attach", "audit", "check", "detach", "list", "revoke"])
        for (const command of connections.commands) {
            for (const option of command.options) {
                expect(option.long ?? "").not.toMatch(/key|value|secret|token|credential/i)
            }
        }
    })
})
