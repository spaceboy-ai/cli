import { fetchAnsweringAdmission } from "./admissionCheck.js"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { adoptionPolling } from "../src/commands/adopt.js"
import { appAuthUrl, appRequestRetry } from "../src/commands/app.js"
import { deployHeartbeat } from "../src/commands/deploy.js"
import { compactAdoption } from "../src/commands/push.js"
import { apiEnvironment, environmentNotice } from "../src/config.js"
import { runCli } from "../src/program.js"

// These tests shell out to git/tar; on a loaded CI runner that is wall-clock bound, so
// the default 5 s per-test timeout is too tight. Bound them generously instead.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/**
 * The findings of the cold-start usability run (a fresh agent, the website
 * only): which backend the CLI talks to, the verification step after a
 * deploy, a silent first deploy, and `push` output an agent can read.
 */

let scratch: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()
const savedPolling = { ...adoptionPolling }
const savedRetry = { ...appRequestRetry }
const savedHeartbeat = { ...deployHeartbeat }

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data }) })
}

function mockJson(status: number, body: unknown): void {
    fetchMock.mockResolvedValueOnce({ status, ok: status < 400, headers: new Headers(), json: async () => body })
}

/** What Cloud Run answers before a new service is public: an HTML page. */
function mockNotJson(status: number): void {
    fetchMock.mockResolvedValueOnce({
        status,
        ok: false,
        headers: new Headers(),
        json: async () => {
            throw new SyntaxError("Unexpected token <")
        },
    })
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
    paidAppQuantity: 0,
}
const currentUser = {
    currentUser: { id: "usr_1", email: "a@example.com", username: "a", accounts: [account], currentAccount: account },
}

const graphqlUrl = "https://us-central1-proj.cloudfunctions.net/notesdev__graphql__request__api"
const authUrl = "https://us-central1-proj.cloudfunctions.net/notesdev__auth__request__api"
const minted = {
    mintDevAppSession: {
        accessToken: "minted.token",
        tokenType: "bearer",
        expiresInSeconds: 3600,
        email: "test-user@notes-dev.dev.repobot.test",
        graphqlUrl,
        environmentId: "env_dev",
    },
}
const noApplicationUser = {
    errors: [
        {
            message: "The request has no authenticated application user.",
            path: ["currentUser"],
            extensions: { code: "UNAUTHENTICATED" },
        },
    ],
    data: null,
}

function adoption(status: string, extra: object = {}) {
    return {
        id: "rad_1",
        projectId: "prj_1",
        status,
        sourceLabel: "app@abc",
        kernelBaseRef: null,
        archiveByteSize: 100,
        archiveSha256: "a".repeat(64),
        templateRef: null,
        report: {
            verdict: "CLEAN",
            digest: "d".repeat(64),
            fileCount: 1,
            totalBytes: 10,
            symlinkCount: 0,
            executableCount: 0,
            kernelContractVersion: 8,
            templateKernelContractVersion: 8,
            templateRef: null,
            ruleCounts: [
                { rule: "secret.generic-api-key", count: 10 },
                { rule: "kernel.drift", count: 1 },
            ],
            findings: [
                { severity: "WARNING", rule: "secret.generic-api-key", path: "src/mine.ts", line: 3, message: "A possible secret." },
                ...Array.from({ length: 9 }, (_, index) => ({
                    severity: "INFO",
                    rule: "secret.generic-api-key",
                    path: `test/fixture${index}.ts`,
                    line: 1,
                    message: "A possible secret. (Unchanged from the project's template, so nothing to acknowledge.)",
                })),
                { severity: "INFO", rule: "kernel.drift", path: "web/core/a.ts", line: null, message: "Kernel file." },
            ],
            findingsTruncated: false,
            kernelDriftPaths: [],
            templateModifiedPaths: [],
            templateDeletedPaths: [],
        },
        branch: null,
        commitSha: null,
        prNumber: null,
        prUrl: null,
        failureReason: null,
        createdTime: "2026-11-25T00:00:00Z",
        ...extra,
    }
}

const succeededDeploy = {
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_dev",
    environmentName: "Dev",
    environmentMode: "DEVELOPMENT",
    status: "SUCCEEDED",
    stage: null,
    resultUrl: "https://notes.dev-sites.spaceboy.ai",
    failureReason: null,
    createdTime: "2026-11-25T00:00:00Z",
    finishedAt: "2026-11-25T00:05:00Z",
}

const infrastructure = {
    environmentInfrastructure: {
        id: "efi_1",
        environmentId: "env_dev",
        status: "READY",
        deploySlug: "notes-dev",
        hostingUrl: "https://notes.dev-sites.spaceboy.ai",
        graphqlUrl,
        failureReason: null,
    },
}

const gitIdentity = ["-c", "user.name=Test", "-c", "user.email=test@example.test"]

function makeRepo(): string {
    const repo = join(scratch, "app")
    mkdirSync(repo)
    execFileSync("git", ["-C", repo, "init", "--quiet"])
    writeFileSync(join(repo, "README.md"), "hi\n")
    execFileSync("git", ["-C", repo, "add", "-A"])
    execFileSync("git", ["-C", repo, ...gitIdentity, "commit", "--quiet", "-m", "init"])
    return repo
}

/** The API calls of a push that goes through, up to the deploy request. */
function mockPushUntilDeploy(): void {
    mockGraphql({ repoAdoptions: [] })
    mockGraphql({ createRepoAdoption: { uploadUrl: "https://storage.test/up", uploadExpiresAt: "x", adoption: adoption("AWAITING_UPLOAD") } })
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers() })
    mockGraphql({ submitRepoAdoption: adoption("AWAITING_CONFIRMATION") })
    mockGraphql({ confirmRepoAdoption: adoption("AWAITING_REVIEW", { prUrl: "https://github.test/pr/1" }) })
    mockGraphql({ acceptRepoAdoption: adoption("ACCEPTED", { commitSha: "f00" }) })
    mockGraphql({ userDidRequestEnvironmentDeploy: { ...succeededDeploy, status: "QUEUED" } })
}

describe("cold-start findings", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        scratch = mkdtempSync(join(tmpdir(), "spaceboy-coldstart-test-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(scratch, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.spaceboy.ai/graphql"
        adoptionPolling.intervalMs = 0
        appRequestRetry.intervalMs = 0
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
        vi.stubGlobal("fetch", fetchAnsweringAdmission(fetchMock))
        fetchMock.mockReset()
    })

    afterEach(() => {
        Object.assign(adoptionPolling, savedPolling)
        Object.assign(appRequestRetry, savedRetry)
        Object.assign(deployHeartbeat, savedHeartbeat)
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        vi.useRealTimers()
        rmSync(scratch, { recursive: true, force: true })
        delete process.env["SPACEBOY_CONFIG_PATH"]
        delete process.env["SPACEBOY_API_KEY"]
        delete process.env["SPACEBOY_API_URL"]
        delete process.env["SPACEBOY_DASHBOARD_URL"]
    })

    describe("which backend the CLI talks to", () => {
        it("names production, development and anything else", () => {
            expect(apiEnvironment("https://api.spaceboy.ai/graphql")).toEqual({ name: "production", host: "api.spaceboy.ai" })
            expect(apiEnvironment("https://us-central1-repobot-prod-000000.cloudfunctions.net/graphql__request__api").name).toBe("production")
            expect(apiEnvironment("https://api.dev.spaceboy.ai/graphql")).toEqual({ name: "development", host: "api.dev.spaceboy.ai" })
            expect(apiEnvironment("https://us-central1-repobot-dev-000000.cloudfunctions.net/graphql__request__api").name).toBe("development")
            expect(apiEnvironment("http://127.0.0.1:5001/graphql")).toEqual({ name: "custom", host: "127.0.0.1:5001" })
        })

        it("says one line only when it is not production", () => {
            expect(environmentNotice("https://api.spaceboy.ai/graphql")).toBeUndefined()
            expect(environmentNotice("https://api.dev.spaceboy.ai/graphql")).toBe("Spaceboy (development): api.dev.spaceboy.ai")
            expect(environmentNotice("http://127.0.0.1:5001/graphql")).toBe("Spaceboy (custom API): 127.0.0.1:5001")
        })

        it("whoami on production says nothing about the environment", async () => {
            mockGraphql(currentUser)
            expect(await run(["whoami"])).toBe(0)
            expect(stdoutLines.join("")).not.toContain("Spaceboy (")
            stdoutLines = []
            mockGraphql(currentUser)
            expect(await run(["--json", "whoami"])).toBe(0)
            expect(JSON.parse(stdoutLines.join(""))).not.toHaveProperty("environment")
        })

        it("whoami against development says so, in text and in --json", async () => {
            process.env["SPACEBOY_API_URL"] = "https://api.dev.spaceboy.ai/graphql"
            mockGraphql(currentUser)
            expect(await run(["whoami"])).toBe(0)
            expect(stdoutLines.join("").split("\n")[0]).toBe("Spaceboy (development): api.dev.spaceboy.ai")
            stdoutLines = []
            mockGraphql(currentUser)
            expect(await run(["--json", "whoami"])).toBe(0)
            expect(JSON.parse(stdoutLines.join(""))).toMatchObject({
                email: "a@example.com",
                environment: "development",
                apiUrl: "https://api.dev.spaceboy.ai/graphql",
            })
        })

        it("start against development opens with the environment line and points at the development guide", async () => {
            process.env["SPACEBOY_API_URL"] = "https://api.dev.spaceboy.ai/graphql"
            const dir = join(scratch, "linked")
            mkdirSync(join(dir, ".spaceboy"), { recursive: true })
            writeFileSync(join(dir, ".spaceboy", "project.json"), JSON.stringify({ projectId: "prj_1" }))

            expect(await run(["--json", "start", "--dir", dir])).toBe(0)

            expect(stderrLines.join("").split("\n")[0]).toBe("Spaceboy (development): api.dev.spaceboy.ai")
            expect(JSON.parse(stdoutLines.join("")).next).toContain("https://dev.spaceboy.ai/docs/agents/quickstart.md")
        })

        it("push against development opens with the environment line; on production it does not", async () => {
            const repo = makeRepo()
            process.env["SPACEBOY_API_URL"] = "https://api.dev.spaceboy.ai/graphql"
            mockGraphql({ repoAdoptions: [{ ...adoption("AWAITING_REVIEW"), report: null }] })
            expect(await run(["push", "--project", "prj_1", "--source", repo])).toBe(1)
            expect(stderrLines.join("").split("\n")[0]).toBe("Spaceboy (development): api.dev.spaceboy.ai")

            stderrLines = []
            process.env["SPACEBOY_API_URL"] = "https://api.spaceboy.ai/graphql"
            mockGraphql({ repoAdoptions: [{ ...adoption("AWAITING_REVIEW"), report: null }] })
            expect(await run(["push", "--project", "prj_1", "--source", repo])).toBe(1)
            expect(stderrLines.join("")).not.toContain("Spaceboy (")
        })
    })

    describe("app request right after a deploy", () => {
        it("retries while the endpoint is not public yet, with one clear line, then prints the answer", async () => {
            appRequestRetry.totalMs = 60_000
            mockGraphql(minted)
            mockNotJson(401)
            mockNotJson(401)
            mockJson(200, { data: { __typename: "Query" } })

            const exitCode = await run(["app", "request", "--project", "prj_1", "--query", "{ __typename }"])

            expect(exitCode).toBe(0)
            expect(JSON.parse(stdoutLines.join(""))).toEqual({ data: { __typename: "Query" } })
            const stderr = stderrLines.join("")
            expect(stderr.match(/retrying for up to/g)).toHaveLength(1)
            expect(stderr).toContain("The app answered HTTP 401 with a non-GraphQL page")
            expect(stderr).toContain("HTTP 401")
            expect(fetchMock).toHaveBeenCalledTimes(4)
        })

        it("gives up after the retry window, saying what it saw and what to do", async () => {
            appRequestRetry.totalMs = 0
            mockGraphql(minted)
            mockNotJson(401)

            const exitCode = await run(["--json", "app", "request", "--project", "prj_1", "--query", "{ __typename }"])

            expect(exitCode).toBe(1)
            const message = JSON.parse(stdoutLines.join("")).error.message as string
            expect(message).toContain("HTTP 401")
            // What was seen, not a guess: a 401 page is the access check in front
            // of the app (a session it did not accept, or a deploy under a minute old).
            expect(message).toContain("access check in front of the app")
            expect(message).toContain("test session")
            expect(message).not.toContain("A new deploy's endpoint")
        })

        it("explains a test session that an older starter gives no app user, with the upgrade that fixes it", async () => {
            mockGraphql(minted)
            mockJson(200, noApplicationUser)

            const exitCode = await run(["app", "request", "--project", "prj_1", "--query", "{ currentUser { id } }"])

            expect(exitCode).toBe(0)
            expect(JSON.parse(stdoutLines.join(""))).toEqual(noApplicationUser)
            const stderr = stderrLines.join("")
            expect(stderr).toContain("The API accepted the test session but gave it no app user")
            expect(stderr).toContain("spaceboy kernel upgrade")
        })
    })

    describe("signing in through the app's own sign-in", () => {
        it("finds the sign-in service beside the GraphQL API", () => {
            expect(appAuthUrl(graphqlUrl)).toBe(authUrl)
            expect(() => appAuthUrl("https://example.test/graphql")).toThrow(/sign-in service/)
        })

        it("--send-code asks the app to email a code and names the command that finishes", async () => {
            mockGraphql(minted)
            mockJson(200, {})

            const exitCode = await run(["--json", "app", "signin", "--project", "prj_1", "--email", "Me@Acme-Mail.co", "--send-code"])

            expect(exitCode).toBe(0)
            const [url, init] = fetchMock.mock.calls[1]!
            expect(url).toBe(`${authUrl}/otp`)
            expect(JSON.parse((init as { body: string }).body)).toEqual({ email: "me@acme-mail.co" })
            expect(JSON.parse(stdoutLines.join(""))).toEqual({
                event: "code_sent",
                email: "me@acme-mail.co",
                environmentId: "env_dev",
                next: "spaceboy app signin --project prj_1 --email me@acme-mail.co --code <code>",
            })
        })

        const testInboxMessage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
            id: "mm_1",
            direction: "outbound",
            kind: "auth",
            state: "held",
            reason: "test_inbox",
            detail: "Kept in this development environment's test inbox",
            mode: null,
            credential: "environment_token",
            from: "apps@mail.platform.example",
            to: ["rider@example.com"],
            cc: [],
            deliveredTo: [],
            subject: "[sign-in mail: magicLink]",
            thread: null,
            replyAddress: null,
            messageId: null,
            sizeBytes: 10,
            attachmentCount: 0,
            spf: null,
            dkim: null,
            dmarc: null,
            suspicious: null,
            fromExpectedSender: null,
            matchBy: null,
            createdTime: new Date().toISOString(),
            ...overrides,
        })

        it("--send-code for a test address reads the code from the development test inbox and signs in, in one step", async () => {
            mockGraphql(minted)
            mockJson(200, {})
            mockGraphql(currentUser)
            mockGraphql({ mailMessages: { messages: [testInboxMessage()] } })
            mockGraphql({ mailMessage: { ...testInboxMessage(), text: "Sign-in code: 731942" } })
            mockJson(200, { access_token: "rider.token", token_type: "bearer", expires_in: 3600, refresh_token: "refresh_r" })

            const exitCode = await run(["--json", "app", "signin", "--project", "prj_1", "--email", "rider@example.com", "--send-code"])

            expect(exitCode).toBe(0)
            expect(fetchMock.mock.calls[1]![0]).toBe(`${authUrl}/otp`)
            const inboxQuery = JSON.parse((fetchMock.mock.calls[3]![1] as { body: string }).body)
            expect(inboxQuery.variables.input).toMatchObject({ environmentId: "env_dev", state: "held", search: "rider@example.com" })
            const [verifyUrl, verifyInit] = fetchMock.mock.calls[5]!
            expect(verifyUrl).toBe(`${authUrl}/verify`)
            expect(JSON.parse((verifyInit as { body: string }).body)).toEqual({ email: "rider@example.com", code: "731942" })
            expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ accessToken: "rider.token", email: "rider@example.com", appUser: true })
        })

        it("a refused --send-code carries the platform's mail-log reason, machine-readable in --json", async () => {
            mockGraphql(minted)
            mockJson(503, { error: { message: "We could not send your code. Try again in a minute." } })
            mockGraphql(currentUser)
            mockGraphql({
                mailMessages: {
                    messages: [
                        testInboxMessage({
                            state: "refused",
                            reason: "auth_recipient_not_member",
                            detail: "This project is not published, so its sign-in mail goes only to members of its own organisation.",
                            to: ["stranger@acme-mail.co"],
                        }),
                    ],
                },
            })

            const exitCode = await run(["--json", "app", "signin", "--project", "prj_1", "--email", "stranger@acme-mail.co", "--send-code"])

            expect(exitCode).toBe(1)
            const error = JSON.parse(stdoutLines.join("")).error
            expect(error.message).toContain("auth_recipient_not_member")
            expect(error.message).toContain("rider@example.com")
            expect(error.details).toEqual({
                mail: {
                    state: "refused",
                    reason: "auth_recipient_not_member",
                    detail: "This project is not published, so its sign-in mail goes only to members of its own organisation.",
                    mailMessageId: "mm_1",
                },
            })
        })

        it("mail test-inbox refuses production before any request", async () => {
            expect(await run(["mail", "test-inbox", "--project", "prj_1", "--target", "production"])).toBe(2)
            expect(await run(["mail", "test-inbox", "--environment", "production", "--project", "prj_1"])).toBe(2)
            expect(fetchMock).not.toHaveBeenCalled()
        })

        it("--code completes the sign-in, keeps the session privately, and app request then runs as that user", async () => {
            mockGraphql(minted)
            mockJson(200, { access_token: "app.user.token", token_type: "bearer", expires_in: 3600, refresh_token: "refresh_1", email: "me@example.com" })

            expect(await run(["--json", "app", "signin", "--project", "prj_1", "--email", "me@example.com", "--code", "123456"])).toBe(0)

            const [url, init] = fetchMock.mock.calls[1]!
            expect(url).toBe(`${authUrl}/verify`)
            expect(JSON.parse((init as { body: string }).body)).toEqual({ email: "me@example.com", code: "123456" })
            expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ accessToken: "app.user.token", email: "me@example.com", appUser: true })
            const sessionsPath = join(scratch, "app-sessions.json")
            expect(statSync(sessionsPath).mode & 0o777).toBe(0o600)
            expect(JSON.parse(readFileSync(sessionsPath, "utf8"))["prj_1"]).toMatchObject({ email: "me@example.com", refreshToken: "refresh_1" })

            // No mint this time: the kept session is the identity.
            fetchMock.mockReset()
            stdoutLines = []
            mockJson(200, { data: { currentUser: { id: "usr_app_1" } } })
            expect(await run(["app", "request", "--project", "prj_1", "--query", "{ currentUser { id } }"])).toBe(0)
            expect(fetchMock).toHaveBeenCalledTimes(1)
            const [appUrl, appInit] = fetchMock.mock.calls[0]!
            expect(appUrl).toBe(graphqlUrl)
            expect((appInit as { headers: Record<string, string> }).headers["authorization"]).toBe("bearer app.user.token")
            expect(JSON.parse(stdoutLines.join(""))).toEqual({ data: { currentUser: { id: "usr_app_1" } } })

            // --test-identity goes back to the minted one; signout forgets the session.
            fetchMock.mockReset()
            mockGraphql(minted)
            mockJson(200, { data: { __typename: "Query" } })
            expect(await run(["app", "request", "--project", "prj_1", "--test-identity", "--query", "{ __typename }"])).toBe(0)
            expect((fetchMock.mock.calls[1]![1] as { headers: Record<string, string> }).headers["authorization"]).toBe("bearer minted.token")
            expect(await run(["app", "signout", "--project", "prj_1"])).toBe(0)
            expect(JSON.parse(readFileSync(sessionsPath, "utf8"))).toEqual({})
        })

        it("refreshes a kept session whose access token has run out", async () => {
            writeFileSync(
                join(scratch, "app-sessions.json"),
                JSON.stringify({
                    prj_1: {
                        projectId: "prj_1",
                        environmentId: "env_dev",
                        email: "me@example.com",
                        accessToken: "old.token",
                        tokenType: "bearer",
                        refreshToken: "refresh_1",
                        expiresAt: Date.now() - 1000,
                        authUrl,
                        graphqlUrl,
                    },
                }),
            )
            mockJson(200, { access_token: "new.token", token_type: "bearer", expires_in: 3600, refresh_token: "refresh_2" })
            mockJson(200, { data: { __typename: "Query" } })

            expect(await run(["app", "request", "--project", "prj_1", "--query", "{ __typename }"])).toBe(0)

            expect(fetchMock.mock.calls[0]![0]).toBe(`${authUrl}/token`)
            expect(JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)).toEqual({ grant_type: "refresh_token", refresh_token: "refresh_1" })
            expect((fetchMock.mock.calls[1]![1] as { headers: Record<string, string> }).headers["authorization"]).toBe("bearer new.token")
            expect(JSON.parse(readFileSync(join(scratch, "app-sessions.json"), "utf8"))["prj_1"].refreshToken).toBe("refresh_2")
        })

        it("--send-code without --email is a usage error before any request", async () => {
            expect(await run(["app", "signin", "--project", "prj_1", "--send-code"])).toBe(2)
            expect(fetchMock).not.toHaveBeenCalled()
            expect(existsSync(join(scratch, "app-sessions.json"))).toBe(false)
        })
    })

    describe("push output", () => {
        it("counts INFO findings instead of listing them, and keeps warnings in full", () => {
            const compact = compactAdoption(adoption("ACCEPTED") as never)
            expect(compact.report?.findings).toEqual([
                { severity: "WARNING", rule: "secret.generic-api-key", path: "src/mine.ts", line: 3, message: "A possible secret." },
            ])
            expect(compact.report?.infoFindingCounts).toEqual([
                { rule: "secret.generic-api-key", count: 9 },
                { rule: "kernel.drift", count: 1 },
            ])
            expect(compact.report?.unchangedStarterFindingCount).toBe(9)
            expect(compact.report?.notices).toEqual([])
        })

        it("lists the payments Stripe notice in full instead of counting it", () => {
            const base = adoption("ACCEPTED")
            const notice = {
                severity: "INFO",
                rule: "payments.stripe_needed_for_production",
                path: "repobot.deploy.json",
                line: null,
                message: "This app takes payments (PAYMENTS). Connect with: spaceboy integrations stripe connect",
            }
            const compact = compactAdoption({ ...base, report: { ...base.report, findings: [...base.report.findings, notice] } } as never)
            expect(compact.report?.notices).toEqual([notice])
            expect(compact.report?.infoFindingCounts.map((entry) => entry.rule)).not.toContain(notice.rule)
        })

        it("--json puts status and url first and lists no INFO finding", async () => {
            const repo = makeRepo()
            mockPushUntilDeploy()
            mockGraphql({ environmentDeployById: succeededDeploy })
            mockGraphql(infrastructure)

            const exitCode = await run(["--json", "push", "--project", "prj_1", "--source", repo, "--acknowledge", "d".repeat(64)])

            expect(exitCode).toBe(0)
            const text = stdoutLines.join("")
            const output = JSON.parse(text)
            expect(Object.keys(output).slice(0, 2)).toEqual(["status", "url"])
            expect(output.status).toBe("SUCCEEDED")
            expect(output.url).toBe("https://notes.dev-sites.spaceboy.ai")
            expect(output.endpoints.graphqlUrl).toBe(graphqlUrl)
            expect(text).not.toContain("test/fixture")
            expect(output.adoption.report.findings).toHaveLength(1)
            expect(output.adoption.report.unchangedStarterFindingCount).toBe(9)
        })

        it("in text mode ends on the marked result, with one line for the informational findings", async () => {
            const repo = makeRepo()
            mockPushUntilDeploy()
            mockGraphql({ environmentDeployById: succeededDeploy })
            mockGraphql(infrastructure)

            const exitCode = await run(["push", "--project", "prj_1", "--source", repo, "--acknowledge", "d".repeat(64)])

            expect(exitCode).toBe(0)
            const lines = stdoutLines.join("").trimEnd().split("\n")
            expect(lines.slice(-2)).toEqual([
                "Result:     SUCCEEDED (development)",
                "URL:        https://notes.dev-sites.spaceboy.ai",
            ])
            const stderr = stderrLines.join("")
            expect(stderr).toContain("Preflight: 10 informational note(s), none blocking, none needing action (")
            expect(stderr).toContain("; 9 about starter files you have not changed). List them with --verbose")
            expect(stderr).not.toContain("test/fixture")
            // No CI verdict on main (no hosted checks): nothing is said about checks.
            expect(stderr).not.toMatch(/Checks on main|green/)
        })
    })

    describe("a slow first deploy", () => {
        it("says what to expect when the backend stage starts, then a line a minute", async () => {
            vi.useFakeTimers()
            const repo = makeRepo()
            mockPushUntilDeploy()
            const running = { ...succeededDeploy, status: "RUNNING", stage: "DEPLOYING_BACKEND" }
            // 5-second polls: 14 of them cover a little over a minute.
            for (let poll = 0; poll < 14; poll += 1) {
                mockGraphql({ environmentDeployById: running })
            }
            mockGraphql({ environmentDeployById: { ...succeededDeploy, stage: "FINALIZING" } })
            mockGraphql(infrastructure)

            const result = run(["push", "--project", "prj_1", "--source", repo, "--acknowledge", "d".repeat(64)])
            await vi.advanceTimersByTimeAsync(80_000)
            expect(await result).toBe(0)

            const stderr = stderrLines.join("")
            expect(stderr).toContain(
                "Deploy edp_1: RUNNING (DEPLOYING_BACKEND): building and rolling out the functions usually takes 2 to 8 minutes",
            )
            expect(stderr.match(/still RUNNING \(DEPLOYING_BACKEND\), 1 min so far/g)).toHaveLength(1)
            expect(stderr).toContain("Deploy edp_1: SUCCEEDED (FINALIZING)")
        })

        it("says where it stands in line while it waits for a database slot", async () => {
            vi.useFakeTimers()
            const repo = makeRepo()
            mockPushUntilDeploy()
            const waiting = (position: number): Record<string, unknown> => ({
                ...succeededDeploy,
                status: "PROVISIONING_INFRA",
                stage: null,
                holdReason: `Waiting for a database slot: position ${position} of 9. New databases on the shared database server are created one at a time; this deploy continues on its own when its turn comes.`,
            })
            mockGraphql({ environmentDeployById: waiting(7) })
            mockGraphql({ environmentDeployById: waiting(7) })
            mockGraphql({ environmentDeployById: waiting(3) })
            mockGraphql({ environmentDeployById: { ...succeededDeploy, stage: "FINALIZING" } })
            mockGraphql(infrastructure)

            const result = run(["push", "--project", "prj_1", "--source", repo, "--acknowledge", "d".repeat(64)])
            await vi.advanceTimersByTimeAsync(30_000)
            expect(await result).toBe(0)

            const stderr = stderrLines.join("")
            expect(stderr.match(/Waiting for a database slot: position 7 of 9/g)).toHaveLength(1)
            expect(stderr).toContain("Deploy edp_1: Waiting for a database slot: position 3 of 9")
            expect(stderr).toContain("Deploy edp_1: SUCCEEDED (FINALIZING)")
        })
    })
})
