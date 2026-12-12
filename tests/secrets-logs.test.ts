import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { hiddenInputStep, initialHiddenInput } from "../src/commands/secrets.js"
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

function secret(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: `psec_${name}`,
        projectId: "prj_1",
        name,
        environmentIds: null,
        createdTime: "2026-11-25T10:00:00Z",
        updatedTime: "2026-11-25T10:00:00Z",
        ...overrides,
    }
}

describe("secrets and logs commands", () => {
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

    it("secrets list prints names and scope, never values", async () => {
        mockGraphql(currentUser)
        mockGraphql({ projectSecrets: [secret("TWILIO_AUTH_TOKEN"), secret("RESEND_API_KEY", { environmentIds: ["env_9"] })] })

        const exitCode = await run(["secrets", "list", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", projectId: "prj_1" })
        const output = stdoutLines.join("")
        expect(output).toContain("TWILIO_AUTH_TOKEN")
        expect(output).toContain("all")
        expect(output).toContain("env_9")
    })

    function change(environmentId: string, target: "DEVELOPMENT" | "PRODUCTION", kind: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            environmentId,
            environmentName: target === "PRODUCTION" ? "Production" : "Development (a)",
            target,
            change: kind,
            fingerprint: kind === "REMOVED" ? null : "a1b2c3",
            previousFingerprint: kind === "CREATED" ? null : "0f0f0f",
            redeployNeeded: false,
            ...extra,
        }
    }

    function withStdin(text: string): () => void {
        const stdin = process.stdin as unknown as { isTTY?: boolean; [Symbol.asyncIterator]: unknown }
        const originalTty = stdin.isTTY
        const originalIterator = stdin[Symbol.asyncIterator]
        stdin.isTTY = false
        stdin[Symbol.asyncIterator] = async function* () {
            yield Buffer.from(text, "utf8")
        }
        return () => {
            stdin.isTTY = originalTty
            stdin[Symbol.asyncIterator] = originalIterator
        }
    }

    it("secrets set without --environment sets every environment and says exactly which", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            setProjectSecretValue: {
                secret: secret("TWILIO_AUTH_TOKEN"),
                created: true,
                deleted: false,
                changes: [change("env_dev", "DEVELOPMENT", "CREATED"), change("env_prod", "PRODUCTION", "CREATED")],
            },
        })

        const exitCode = await run(["--json", "secrets", "set", "TWILIO_AUTH_TOKEN", "--project", "prj_1", "--value", "s3cret"])

        expect(exitCode).toBe(0)
        const set = requestBody(1)
        expect(set.query).toContain("setProjectSecretValue")
        expect(set.variables.input).toMatchObject({
            accountId: "acct_1",
            projectId: "prj_1",
            name: "TWILIO_AUTH_TOKEN",
            value: "s3cret",
            environments: null,
        })
        expect(typeof set.variables.input["idempotencyKey"]).toBe("string")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.created).toBe(true)
        expect(output.changes.map((entry: { environmentId: string }) => entry.environmentId)).toEqual(["env_dev", "env_prod"])
        expect(JSON.stringify(output)).not.toContain("s3cret")
        expect(stderrLines.join("")).toContain("shell history")
    })

    it("secrets set --environment names only those environments, passes aliases through, and says a redeploy is needed", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            setProjectSecretValue: {
                secret: secret("PARTNER_KEY"),
                created: false,
                deleted: false,
                changes: [change("env_prod", "PRODUCTION", "UPDATED", { redeployNeeded: true })],
            },
        })
        const restore = withStdin("pk_live_invented\n")
        let exitCode: number
        try {
            exitCode = await run(["secrets", "set", "PARTNER_KEY", "--project", "prj_1", "--environment", "production"])
        } finally {
            restore()
        }

        expect(exitCode).toBe(0)
        // Sent as read; the server trims edge whitespace (trim: true, the default).
        expect(requestBody(1).variables.input).toMatchObject({ value: "pk_live_invented\n", environments: ["production"], trim: true })
        const all = stdoutLines.join("") + stderrLines.join("")
        expect(all).toContain("Updated PARTNER_KEY")
        expect(all).toContain("Production (production, env_prod): changed 0f0f0f -> a1b2c3; redeploy needed")
        expect(all).toContain("spaceboy deploy --project prj_1 --target production")
        expect(all).not.toContain("pk_live_invented")
    })

    it("secrets set --no-trim sends the bytes exactly and asks the server not to trim; refuses NUL and oversized values before sending", async () => {
        mockGraphql(currentUser)
        mockGraphql({ setProjectSecretValue: { secret: secret("PEM_KEY"), created: true, deleted: false, changes: [] } })
        const pem = "-----BEGIN KEY-----\nabc\n-----END KEY-----\n"
        const restore = withStdin(pem)
        try {
            expect(await run(["secrets", "set", "PEM_KEY", "--project", "prj_1", "--no-trim", "--environment", "development"])).toBe(0)
        } finally {
            restore()
        }
        expect(requestBody(1).variables.input).toMatchObject({ value: pem, trim: false })

        // Only whitespace is empty once trimmed: refused before sending.
        fetchMock.mockReset()
        expect(await run(["secrets", "set", "BLANK", "--project", "prj_1", "--value", " \n "])).toBe(2)

        fetchMock.mockReset()
        expect(await run(["secrets", "set", "BAD", "--project", "prj_1", "--value", "a\u0000b"])).toBe(2)
        expect(await run(["secrets", "set", "BIG", "--project", "prj_1", "--value", "x".repeat(8193)])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain("NUL")
    })

    it("secrets set --deploy redeploys each target that needs it", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            setProjectSecretValue: {
                secret: secret("PARTNER_KEY"),
                created: false,
                deleted: false,
                changes: [change("env_dev", "DEVELOPMENT", "UPDATED", { redeployNeeded: true })],
            },
        })
        const deploy = { id: "edp_1", projectId: "prj_1", environmentId: "env_dev", target: "DEVELOPMENT", status: "SUCCEEDED", createdTime: "2026-11-29T10:00:00Z" }
        mockGraphql({ userDidRequestEnvironmentDeploy: deploy })
        mockGraphql({ environmentDeployById: deploy })

        const exitCode = await run(["--json", "secrets", "set", "PARTNER_KEY", "--project", "prj_1", "--value", "v", "--environment", "development", "--deploy"])

        expect(exitCode).toBe(0)
        expect(requestBody(2).variables.input).toMatchObject({ projectId: "prj_1", target: "DEVELOPMENT" })
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.deploys).toEqual([{ target: "development", deployId: "edp_1", status: "SUCCEEDED" }])
    })

    it("secrets set surfaces the server's reserved-name refusal with a non-zero exit", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, [
            {
                message: "Names starting with VITE_ are reserved for the platform's own environment wiring",
                extensions: { code: "INVALID_ARGUMENT" },
            },
        ])

        const exitCode = await run(["secrets", "set", "VITE_KEY", "--project", "prj_1", "--value", "x"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("reserved")
    })

    it("secrets set on production of an unpublished project gives the paywall: code, price, the command, the link", async () => {
        mockGraphql(currentUser)
        mockGraphql(null, [
            {
                message:
                    "Connecting your own service keys comes with a published project ($10 a month). Production secrets need the project published (spaceboy billing publish --project prj_1); development environments take secrets without publishing: pass --environment development.",
                extensions: {
                    code: "FAILED_PRECONDITION",
                    usageBilling: {
                        code: "NOT_PUBLISHED",
                        projectId: "prj_1",
                        amountUsd: 10,
                        interval: "month",
                        nextCommand: "spaceboy billing publish --project prj_1",
                        billingPageUrl: "https://spaceboy.test/console/billing?org=acme",
                    },
                },
            },
        ])

        const exitCode = await run(["--json", "secrets", "set", "API_TOKEN", "--project", "prj_1", "--value", "x", "--environment", "production"])

        expect(exitCode).toBe(4)
        const error = JSON.parse(stdoutLines.join("")).error
        expect(error.code).toBe("NOT_PUBLISHED")
        expect(error.message).toContain("--environment development")
        expect(error.action).toEqual({ kind: "run_command", value: "spaceboy billing publish --project prj_1" })
        expect(error.details.usageBilling).toMatchObject({ amountUsd: 10, billingPageUrl: "https://spaceboy.test/console/billing?org=acme" })
    })

    it("secrets list shows each environment: set or not, fingerprint, updated; never values", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            projectSecrets: [
                secret("PARTNER_KEY", {
                    environmentIds: ["env_dev", "env_prod"],
                    environments: [
                        { environmentId: "env_prod", environmentName: "Production", target: "PRODUCTION", isSet: true, source: "ENVIRONMENT", fingerprint: "aaaaaa", updatedTime: "2026-11-29T10:00:00Z" },
                        { environmentId: "env_dev", environmentName: "Development (a)", target: "DEVELOPMENT", isSet: false, source: "NONE", fingerprint: null, updatedTime: null },
                    ],
                }),
            ],
        })

        expect(await run(["secrets", "list", "--project", "prj_1"])).toBe(0)

        expect(requestBody(1).query).toContain("environments { environmentId")
        const output = stdoutLines.join("")
        expect(output).toContain("FINGERPRINT")
        expect(output).toMatch(/PARTNER_KEY\s+Production \(env_prod\)\s+production\s+yes \(this one\)\s+aaaaaa/)
        expect(output).toMatch(/PARTNER_KEY\s+Development \(a\) \(env_dev\)\s+development\s+no\s+-/)
    })

    it("secrets unset removes one environment's value and reports the rest untouched", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            unsetProjectSecretValue: { secret: secret("PARTNER_KEY"), created: false, deleted: false, changes: [change("env_prod", "PRODUCTION", "REMOVED")] },
        })

        expect(await run(["secrets", "unset", "PARTNER_KEY", "--project", "prj_1", "--environment", "env_prod"])).toBe(0)

        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", projectId: "prj_1", name: "PARTNER_KEY", environments: ["env_prod"] })
        expect(stdoutLines.join("") + stderrLines.join("")).toContain("Production (production, env_prod): unset was 0f0f0f")
    })

    it("the hidden prompt keeps a pasted multi-line value whole (bracketed or not) and finishes it with Ctrl-D; Enter finishes a typed value", () => {
        const typed = hiddenInputStep(hiddenInputStep(initialHiddenInput, "sk_test_"), "invented\r")
        expect(typed).toMatchObject({ value: "sk_test_invented", done: true, multiline: false })

        const pem = "-----BEGIN KEY-----\r\nabc\r\n-----END KEY-----"
        let bracketed = hiddenInputStep(initialHiddenInput, `\u001b[200~${pem}\r\u001b[201~`)
        expect(bracketed.done).toBe(false)
        bracketed = hiddenInputStep(bracketed, "\u0004")
        expect(bracketed).toMatchObject({ value: "-----BEGIN KEY-----\nabc\n-----END KEY-----\n", done: true, multiline: true })

        // A terminal without bracketed paste: the whole paste arrives in one chunk.
        let unbracketed = hiddenInputStep(initialHiddenInput, "line1\rline2\rline3")
        expect(unbracketed).toMatchObject({ value: "line1\nline2\nline3", done: false, multiline: true })
        unbracketed = hiddenInputStep(unbracketed, "\r")
        expect(unbracketed.done).toBe(false)
        unbracketed = hiddenInputStep(unbracketed, "\u0004")
        expect(unbracketed).toMatchObject({ value: "line1\nline2\nline3\n", done: true })

        expect(hiddenInputStep(initialHiddenInput, "ab\u007fc\r").value).toBe("ac")
        expect(hiddenInputStep(initialHiddenInput, "abc\u0003").cancelled).toBe(true)
    })

    it("secrets set says when a value was stored for development only, and which environments kept their own value", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            setProjectSecretValue: {
                secret: secret("PARTNER_KEY"),
                created: true,
                deleted: false,
                allEnvironments: false,
                classes: ["DEVELOPMENT"],
                defaultedToDevelopment: true,
                changes: [
                    change("env_dev", "DEVELOPMENT", "CREATED"),
                    change("env_mate", "DEVELOPMENT", "UNCHANGED", { environmentName: "Development (b)", keptOwnValue: true }),
                ],
            },
        })
        expect(await run(["secrets", "set", "PARTNER_KEY", "--project", "prj_1", "--value", "v"])).toBe(0)
        const all = stdoutLines.join("") + stderrLines.join("")
        expect(all).toContain("on every development environment (and ones created later)")
        expect(all).toContain("kept its own value")
        expect(all).toContain("Stored for development only")
        expect(all).toContain("--environment all")
    })

    it("secrets doctor prints its warnings (values to re-set, production's credential in development)", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            projectSecretsDoctor: {
                manifestFound: false,
                declaredNames: [],
                environments: [],
                secrets: [],
                warnings: [
                    { code: "VALUE_ALTERED_IN_DELIVERY", name: "QUOTED_KEY", environmentIds: [], message: "QUOTED_KEY: this value contains characters that were being altered; re-set it to store it exactly" },
                    { code: "PRODUCTION_VALUE_IN_DEVELOPMENT", name: "LIVE_KEY", environmentIds: ["env_dev"], message: "LIVE_KEY: Development (a) receives the value production uses." },
                ],
            },
        })
        expect(await run(["secrets", "doctor", "--project", "prj_1"])).toBe(0)
        const all = stdoutLines.join("")
        expect(all).toContain("WARNING QUOTED_KEY: this value contains characters that were being altered; re-set it to store it exactly")
        expect(all).toContain("WARNING LIVE_KEY")
    })

    it("secrets doctor reports what is missing per environment and exits 1, with the report in --json details", async () => {
        const report = {
            manifestFound: true,
            declaredNames: ["PARTNER_KEY", "WEBHOOK_SECRET"],
            environments: [
                { environmentId: "env_dev", environmentName: "Development (a)", target: "DEVELOPMENT", missing: [], unsetHere: [] },
                { environmentId: "env_prod", environmentName: "Production", target: "PRODUCTION", missing: ["WEBHOOK_SECRET"], unsetHere: [] },
            ],
            secrets: [{ name: "PARTNER_KEY", sameEverywhere: false, environments: [] }],
        }
        mockGraphql(currentUser)
        mockGraphql({ projectSecretsDoctor: report })

        expect(await run(["--json", "secrets", "doctor", "--project", "prj_1"])).toBe(1)
        const error = JSON.parse(stdoutLines.join("")).error
        expect(error.code).toBe("SECRETS_MISSING")
        expect(error.message).toContain("WEBHOOK_SECRET on Production")
        expect(error.details).toEqual(report)

        stdoutLines.length = 0
        mockGraphql(currentUser)
        mockGraphql({ projectSecretsDoctor: { ...report, environments: report.environments.map((environment) => ({ ...environment, missing: [] })) } })
        expect(await run(["secrets", "doctor", "--project", "prj_1"])).toBe(0)
        expect(stdoutLines.join("")).toMatch(/PARTNER_KEY\s+differ/)
    })

    it("environments list warns on stderr when an address cannot be read", async () => {
        mockGraphql(currentUser)
        mockGraphql({ projectEnvironments: [{ id: "env_prod", name: "Production", target: "PRODUCTION", isDefault: true, isMine: false, url: "https://acme.example.test", status: "READY" }] })
        mockGraphql(null, [{ message: "Not allowed" }])
        expect(await run(["--json", "environments", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))[0]).toMatchObject({ graphqlUrl: null, authUrl: null })
        expect(stderrLines.join("")).toContain("Could not read the GraphQL address of Production (env_prod)")
    })

    it("environments list prints id, name, target, URL and status", async () => {
        mockGraphql(currentUser)
        mockGraphql({
            projectEnvironments: [
                { id: "env_prod", name: "Production", target: "PRODUCTION", isDefault: true, isMine: false, url: "https://acme.example.test", status: "READY" },
                { id: "env_dev", name: "Development (a)", target: "DEVELOPMENT", isDefault: false, isMine: true, url: null, status: "NOT_DEPLOYED" },
            ],
        })
        mockGraphql({ environmentInfrastructure: { id: "i1", environmentId: "env_prod", status: "READY", deploySlug: "acme", hostingUrl: "https://acme.example.test", graphqlUrl: "https://fn.example.test/acme__graphql__request__api", failureReason: null } })
        mockGraphql({ environmentInfrastructure: null })

        expect(await run(["environments", "list", "--project", "prj_1"])).toBe(0)
        expect(requestBody(1).variables.input).toEqual({ accountId: "acct_1", projectId: "prj_1" })
        const output = stdoutLines.join("")
        expect(output).toMatch(/env_prod\s+Production\s+production\s+https:\/\/acme.example.test\s+READY/)
        expect(output).toMatch(/env_dev\s+Development \(a\) \(yours\)\s+development\s+-\s+NOT_DEPLOYED/)
        expect(output).toContain("GraphQL: https://fn.example.test/acme__graphql__request__api")
        expect(output).toContain("Auth:    https://fn.example.test/acme__auth__request__api")
        expect(output).toContain("GraphQL: - (no backend deployed yet)")

        stdoutLines.length = 0
        mockGraphql(currentUser)
        mockGraphql({ projectEnvironments: [{ id: "env_prod", name: "Production", target: "PRODUCTION", isDefault: true, isMine: false, url: "https://acme.example.test", status: "READY" }] })
        mockGraphql({ environmentInfrastructure: { id: "i1", environmentId: "env_prod", status: "READY", deploySlug: "acme", hostingUrl: "https://acme.example.test", graphqlUrl: "https://fn.example.test/acme__graphql__request__api", failureReason: null } })
        expect(await run(["--json", "environments", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))[0]).toMatchObject({
            siteUrl: "https://acme.example.test",
            graphqlUrl: "https://fn.example.test/acme__graphql__request__api",
            authUrl: "https://fn.example.test/acme__auth__request__api",
        })

        stdoutLines.length = 0
        mockGraphql(currentUser)
        mockGraphql({ projectEnvironments: [] })
        expect(await run(["--json", "envs", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toEqual([])
    })

    it("secrets and domains help say what needs a published project", async () => {
        for (const command of [["domains", "--help"], ["domains", "add", "--help"]]) {
            stdoutLines.length = 0
            await run(command)
            expect(stdoutLines.join("").replace(/\s+/g, " "), command.join(" ")).toMatch(/needs a published project: `spaceboy billing publish`/)
        }
        stdoutLines.length = 0
        await run(["secrets", "--help"])
        expect(stdoutLines.join("").replace(/\s+/g, " ")).toMatch(/Development needs no publishing; production needs a published project/)
    })

    it("secrets delete removes the named secret", async () => {
        mockGraphql(currentUser)
        mockGraphql({ projectSecrets: [secret("OLD_KEY")] })
        mockGraphql({ deleteProjectSecret: secret("OLD_KEY") })

        const exitCode = await run(["secrets", "delete", "OLD_KEY", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        expect(requestBody(2).variables.input).toEqual({ accountId: "acct_1", projectId: "prj_1", secretId: "psec_OLD_KEY" })
    })

    it("secrets delete fails cleanly for an unknown name", async () => {
        mockGraphql(currentUser)
        mockGraphql({ projectSecrets: [] })

        const exitCode = await run(["secrets", "delete", "NOPE", "--project", "prj_1"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("No secret named NOPE")
    })

    it("logs resolves the environment from the latest deploy to the target and prints entries", async () => {
        mockGraphql({
            environmentDeploys: [
                {
                    id: "dep_2", projectId: "prj_1", environmentId: "env_prod", environmentName: "Production",
                    environmentMode: "PRODUCTION", status: "SUCCEEDED", stage: null, resultUrl: null,
                    failureReason: null, createdTime: "2026-11-25T10:00:00Z", finishedAt: null,
                },
                {
                    id: "dep_1", projectId: "prj_1", environmentId: "env_dev", environmentName: "Dev",
                    environmentMode: "DEVELOPMENT", status: "SUCCEEDED", stage: null, resultUrl: null,
                    failureReason: null, createdTime: "2026-11-25T09:00:00Z", finishedAt: null,
                },
            ],
        })
        mockGraphql({
            environmentErrorLogs: {
                entries: [
                    {
                        timestamp: "2026-11-25T10:01:00Z", severity: "ERROR", serviceName: "graphql-request-api",
                        message: "boom", traceId: null,
                    },
                ],
                nextPageToken: "tok_2",
            },
        })

        const exitCode = await run(["logs", "--project", "prj_1", "--since", "7d", "--severity", "error"])

        expect(exitCode).toBe(0)
        expect(requestBody(1).variables.input).toEqual({
            environmentId: "env_dev",
            minSeverity: "ERROR",
            windowHours: 168,
            includeConsoleLines: true,
        })
        expect(stdoutLines.join("")).toContain("boom")
        expect(stderrLines.join("")).toContain("--page-token tok_2")
    })

    it("logs asks for the app's plain console lines, and asks as before when the API is older", async () => {
        mockGraphql(null, [
            { message: 'Variable "$input" got invalid value; Field "includeConsoleLines" is not defined by type "EnvironmentErrorLogsInput".' },
        ])
        mockGraphql({ environmentErrorLogs: { entries: [], nextPageToken: null } })

        const exitCode = await run(["logs", "--environment", "env_1", "--search", "order is ready"])

        expect(exitCode).toBe(0)
        expect(requestBody(0).variables.input).toMatchObject({ search: "order is ready", includeConsoleLines: true })
        expect(requestBody(1).variables.input).not.toHaveProperty("includeConsoleLines")
        expect(requestBody(1).variables.input).toMatchObject({ search: "order is ready" })
    })

    it("logs rejects a window that is not a duration, listing valid values, before calling the API", async () => {
        const exitCode = await run(["logs", "--environment", "env_1", "--since", "yesterday"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain("15m, 1h, 6h, 24h, 2d, 7d or 30d")
    })

    it("logs suggests the nearest valid window when the duration is too long", async () => {
        const exitCode = await run(["logs", "--environment", "env_1", "--since", "90d"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain("The nearest valid value is 30d")
    })

    it("logs --since 1h asks the API for its 24h window and drops older entries itself", async () => {
        const recent = new Date(Date.now() - 10 * 60_000).toISOString()
        const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
        mockGraphql({
            environmentErrorLogs: {
                entries: [
                    { timestamp: recent, severity: "ERROR", serviceName: "api", message: "recent boom", traceId: null },
                    { timestamp: old, severity: "ERROR", serviceName: "api", message: "old boom", traceId: null },
                ],
                nextPageToken: "tok_2",
            },
        })

        const exitCode = await run(["--json", "logs", "--environment", "env_1", "--since", "1h"])

        expect(exitCode).toBe(0)
        expect(requestBody(0).variables.input).toMatchObject({ windowHours: 24 })
        const printed = JSON.parse(stdoutLines.join("")) as { entries: Array<{ message: string }>; nextPageToken: string | null }
        expect(printed.entries.map((entry) => entry.message)).toEqual(["recent boom"])
        // Entries are newest first, so nothing newer waits on a later page.
        expect(printed.nextPageToken).toBeNull()
    })

    it("logs maps ordinary durations to the smallest window the API serves", async () => {
        const { parseSince } = await import("../src/commands/logs.js")
        expect(parseSince("15m")).toEqual({ minutes: 15, windowHours: 24, filtered: true })
        expect(parseSince("24h")).toEqual({ minutes: 1440, windowHours: 24, filtered: false })
        expect(parseSince("1d")).toEqual({ minutes: 1440, windowHours: 24, filtered: false })
        expect(parseSince("2d")).toEqual({ minutes: 2880, windowHours: 168, filtered: true })
        expect(parseSince("7d")).toEqual({ minutes: 10080, windowHours: 168, filtered: false })
        expect(parseSince("1w")).toEqual({ minutes: 10080, windowHours: 168, filtered: false })
        expect(parseSince("30d")).toEqual({ minutes: 43200, windowHours: 720, filtered: false })
    })

    it("db tables lists the schema of the named environment", async () => {
        mockGraphql({
            environmentSqlSchema: [
                {
                    name: "todo",
                    rowEstimate: -1,
                    columns: [
                        { name: "id", dataType: "text", isNullable: false, isPrimaryKey: true },
                        { name: "title", dataType: "text", isNullable: false, isPrimaryKey: false },
                    ],
                },
            ],
        })

        const exitCode = await run(["db", "tables", "--environment", "env_1"])

        expect(exitCode).toBe(0)
        expect(requestBody(0).variables.input).toEqual({ environmentId: "env_1" })
        expect(stdoutLines.join("")).toContain("todo (~0 rows): id* text, title text")
    })

    it("db query sends confirmWrite only with --write and prints rows", async () => {
        mockGraphql({
            runEnvironmentSqlQuery: {
                columns: ["count"], rows: [{ values: ["3"] }], rowCount: 1, command: "SELECT", truncated: false,
            },
        })

        const exitCode = await run(["db", "query", "select count(*) from todo", "--environment", "env_1"])

        expect(exitCode).toBe(0)
        expect(requestBody(0).variables.input).toEqual({
            environmentId: "env_1", sql: "select count(*) from todo", confirmWrite: false,
        })
        expect(stdoutLines.join("")).toContain("3")

        mockGraphql({
            runEnvironmentSqlQuery: { columns: [], rows: [], rowCount: 2, command: "DELETE", truncated: false },
        })
        await run(["db", "query", "delete from todo", "--environment", "env_1", "--write"])
        expect(requestBody(1).variables.input).toMatchObject({ confirmWrite: true })
    })

    describe("a person's approval by link (destructive SQL on production)", () => {
        const refusal = {
            code: "PERSON_APPROVAL_REQUIRED",
            approvalUrl: "https://spaceboy.test/cli/login?code=BCDF-GHJK",
            approvalToken: "rbd_secret_token",
            userCode: "BCDF-GHJK",
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            pollIntervalSeconds: 1,
            action: "DESTRUCTIVE_SQL",
            title: "Run SQL that destroys data in the production database of shop-prod",
            details: ["It drops a table or other object: drop table todo"],
        }
        const refused = (): void =>
            mockGraphql(null, [{ message: "A person must approve this.", extensions: { code: "FAILED_PRECONDITION", personApproval: refusal } }])
        const polled = (status: string): void =>
            mockGraphql({ pollCliLogin: { status, token: null, email: null, accountId: null, accountName: null } })
        const header = (callIndex: number, name: string): string | undefined =>
            (fetchMock.mock.calls[callIndex]![1].headers as Record<string, string>)[name]

        it("prints the one link, waits for the person, then repeats the same request with the approval", async () => {
            refused()
            polled("PENDING")
            polled("APPROVED")
            mockGraphql({ runEnvironmentSqlQuery: { columns: [], rows: [], rowCount: 0, command: "DROP", truncated: false } })

            const exitCode = await run(["db", "query", "drop table todo", "--environment", "env_prod", "--write"])

            expect(exitCode).toBe(0)
            expect(header(0, "x-spaceboy-person-approval")).toBe("link")
            expect(header(0, "x-spaceboy-approval-token")).toBeUndefined()
            expect(requestBody(1).variables.input).toEqual({ deviceCode: "rbd_secret_token" })
            expect(header(3, "x-spaceboy-approval-token")).toBe("rbd_secret_token")
            expect(requestBody(3).variables.input).toEqual(requestBody(0).variables.input)
            const stderr = stderrLines.join("")
            expect(stderr.split("https://spaceboy.test/cli/login?code=BCDF-GHJK").length - 1).toBe(2) // the human line and the state line
            expect(stderr).toContain('"state":"WAITING_FOR_PERSON"')
            expect(stderr).toContain('"state":"APPROVED"')
            expect(stderr).not.toContain("rbd_secret_token")
        }, 10_000)

        it("exits 7 with PERSON_APPROVAL_DENIED when the person declines, without repeating the request", async () => {
            refused()
            polled("DENIED")

            const exitCode = await run(["--json", "db", "query", "drop table todo", "--environment", "env_prod", "--write"])

            expect(exitCode).toBe(7)
            expect(JSON.parse(stdoutLines.join("")).error.code).toBe("PERSON_APPROVAL_DENIED")
            expect(fetchMock.mock.calls.length).toBe(2)
        }, 10_000)
    })

    it("db migrations needs a deployed environment", async () => {
        mockGraphql({ environmentDeploys: [] })

        const exitCode = await run(["db", "migrations", "--project", "prj_1"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("Nothing has been deployed to development")
    })

    it("logs --json prints one JSON value with the environment id", async () => {
        mockGraphql({ environmentErrorLogs: { entries: [], nextPageToken: null } })

        const exitCode = await run(["--json", "logs", "--environment", "env_1"])

        expect(exitCode).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toEqual({ environmentId: "env_1", entries: [], nextPageToken: null })
    })
})
