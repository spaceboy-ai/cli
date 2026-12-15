import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { publishDeclineCode } from "../src/commands/setup.js"
import { GqlSetupEvent } from "../src/operations.js"
import { runCli } from "../src/program.js"

let configDir: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()

function run(args: string[]): Promise<number> {
    return runCli(["node", "repobot", ...args])
}

function mockGraphqlResponse(
    data: unknown,
    errors?: Array<{ message: string; extensions?: object }>,
    headers?: Record<string, string>,
): void {
    fetchMock.mockResolvedValueOnce({
        status: 200,
        headers: new Headers(headers),
        json: async () => ({ data, errors }),
    })
}

/** The variables of the last request whose query mentions `field`. */
function variablesOf(field: string): Record<string, unknown> {
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(call[1].body) as { query: string; variables: Record<string, unknown> })
    return bodies.filter((body) => body.query.includes(field)).at(-1)!.variables
}

/** A production deploy first reads the checks on main; here CI has no verdict. */
function mockNoChecks(): void {
    mockGraphqlResponse({ cicdHealth: { projectId: "prj_1", overall: "NO_DATA", generatedAt: "x", groups: [] } })
}

/** The checks on main are red: the CI run failed on the tip. */
function mockRedChecks(): void {
    mockGraphqlResponse({
        cicdHealth: {
            projectId: "prj_1",
            overall: "FAILING",
            generatedAt: "x",
            groups: [
                {
                    id: "ci",
                    title: "CI & Tests",
                    status: "FAILING",
                    checks: [
                        {
                            id: "ci_run",
                            label: "CI on default branch",
                            detail: "Concluded failure on b1fbe5b",
                            status: "FAILING",
                            url: "https://github.com/o/r/actions/runs/9",
                        },
                    ],
                },
            ],
        },
    })
}

const currentUserData = {
    currentUser: {
        id: "usr_1",
        email: "agent@example.com",
        username: "agent",
        accounts: [
            {
                id: "acct_1",
                name: "Acme",
                slug: "acme",
                planCode: "FREE",
                billingStatus: "ACTIVE",
                projectCount: 1,
                maxProjects: 3,
                canUseApi: true,
                paidSiteQuantity: 1,
                paidAppQuantity: 0,
            },
        ],
        currentAccount: {
            id: "acct_1",
            name: "Acme",
            slug: "acme",
            planCode: "FREE",
            billingStatus: "ACTIVE",
            projectCount: 1,
            maxProjects: 3,
            canUseApi: true,
            paidSiteQuantity: 1,
            paidAppQuantity: 0,
        },
    },
}

describe("spaceboy CLI", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "repobot-cli-test-"))
        process.env["REPOBOT_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["REPOBOT_API_KEY"] = "rbk_test_token"
        delete process.env["REPOBOT_ACCOUNT"]
        process.env["REPOBOT_API_URL"] = "https://api.test/graphql"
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
        delete process.env["REPOBOT_CONFIG_PATH"]
        delete process.env["REPOBOT_API_KEY"]
        delete process.env["REPOBOT_API_URL"]
    })

    it("--version matches package.json (the constant in program.ts must not drift)", async () => {
        const packageJson = JSON.parse(
            readFileSync(new URL("../package.json", import.meta.url), "utf8"),
        ) as { version: string }

        const exitCode = await run(["--version"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("").trim()).toBe(packageJson.version)
    })

    it("bare invocation prints the banner and quickstart, not a usage error", async () => {
        const exitCode = await run([])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("The CLI for agents to build and host full-stack apps")
        expect(output).toContain("Your agent builds it. Spaceboy runs it.")
        expect(output).toContain("$ spaceboy login")
        // No emoji, and no escape codes when stdout is not a terminal.
        expect(output).not.toMatch(/\p{Extended_Pictographic}/u)
        expect(output).not.toContain("\u001b[")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("whoami --json prints the user and sends the bearer token", async () => {
        mockGraphqlResponse(currentUserData)
        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(0)
        const request = fetchMock.mock.calls[0]!
        expect(request[0]).toBe("https://api.test/graphql")
        expect(request[1].headers.authorization).toBe("Bearer rbk_test_token")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.email).toBe("agent@example.com")
        expect(output.account.planCode).toBe("FREE")
    })

    it("warns once when the server advertises a newer minimum CLI version, naming the npm version to install", async () => {
        mockGraphqlResponse(currentUserData, undefined, {
            "x-repobot-min-cli-version": "99.0.0",
        })
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ version: "99.1.0" }) })
        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(0)
        expect(fetchMock.mock.calls[1]![0]).toBe("https://registry.npmjs.org/@spaceboy-ai/cli/latest")
        const warning = stderrLines.join("")
        expect(warning).toContain("the API expects at least 99.0.0")
        expect(warning).toContain("npm install -g @spaceboy-ai/cli@99.1.0")
        expect(warning).toContain("npx -y @spaceboy-ai/cli@99.1.0")
        // stdout stays clean JSON for scripting.
        expect(() => JSON.parse(stdoutLines.join(""))).not.toThrow()
    })

    it("never advises an install when npm has nothing newer than this CLI", async () => {
        mockGraphqlResponse(currentUserData, undefined, {
            "x-repobot-min-cli-version": "99.0.0",
        })
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ version: "0.0.1" }) })
        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(0)
        const warning = stderrLines.join("")
        expect(warning).toContain("the API expects at least 99.0.0")
        expect(warning).toContain("No newer version is published on npm yet (newest: 0.0.1)")
        expect(warning).not.toContain("npm install")
    })

    it("stays truthful when npm cannot be reached", async () => {
        mockGraphqlResponse(currentUserData, undefined, {
            "x-repobot-min-cli-version": "99.0.0",
        })
        fetchMock.mockRejectedValueOnce(new Error("offline"))
        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(0)
        const warning = stderrLines.join("")
        expect(warning).toContain("Could not check npm")
        expect(warning).not.toContain("npm install -g")
    })

    it("stays quiet when the CLI meets the server's minimum version", async () => {
        mockGraphqlResponse(currentUserData, undefined, {
            "x-repobot-min-cli-version": "0.1.0",
        })
        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(0)
        expect(stderrLines.join("")).not.toContain("expects at least")
    })

    it("fails with exit code 3 when no token is configured", async () => {
        delete process.env["REPOBOT_API_KEY"]
        const exitCode = await run(["whoami"])

        expect(exitCode).toBe(3)
        expect(stderrLines.join("")).toContain("Not logged in")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("login stores the token and verifies it against the API", async () => {
        delete process.env["REPOBOT_API_KEY"]
        mockGraphqlResponse(currentUserData)
        const exitCode = await run(["login", "--token", "rbk_fresh_token"])

        expect(exitCode).toBe(0)
        const config = JSON.parse(
            readFileSync(process.env["REPOBOT_CONFIG_PATH"]!, "utf8"),
        )
        expect(config.token).toBe("rbk_fresh_token")
        expect(stderrLines.join("")).toContain("Logged in as agent@example.com")
    })

    it("login rejects tokens without the rbk_ prefix", async () => {
        const exitCode = await run(["login", "--token", "not-a-key"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("login without --token runs the device flow with zero credentials", async () => {
        vi.useFakeTimers()
        try {
            delete process.env["REPOBOT_API_KEY"]
            mockGraphqlResponse({
                createCliLogin: {
                    userCode: "WDJB-MJHT",
                    verificationUrl: "https://app.test/cli/login?code=WDJB-MJHT",
                    deviceCode: "rbd_poll_secret",
                    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
                    pollIntervalSeconds: 5,
                },
            })
            mockGraphqlResponse({
                pollCliLogin: {
                    status: "PENDING",
                    token: null,
                    email: null,
                    accountId: null,
                    accountName: null,
                },
            })
            mockGraphqlResponse({
                pollCliLogin: {
                    status: "CLAIMED",
                    token: "rbk_fresh_from_device_flow",
                    email: "new@example.com",
                    accountId: "acct_9",
                    accountName: "New Org",
                },
            })

            const resultPromise = run(["login"])
            await vi.advanceTimersByTimeAsync(10_000)
            const exitCode = await resultPromise

            expect(exitCode).toBe(0)
            // No credentials on any device-flow request.
            for (const call of fetchMock.mock.calls) {
                expect(call[1].headers.authorization).toBeUndefined()
            }
            expect(stdoutLines.join("")).toContain("https://app.test/cli/login?code=WDJB-MJHT")
            expect(stdoutLines.join("")).toContain("WDJB-MJHT")
            const config = JSON.parse(
                readFileSync(process.env["REPOBOT_CONFIG_PATH"]!, "utf8"),
            )
            expect(config.token).toBe("rbk_fresh_from_device_flow")
            expect(config.accountId).toBe("acct_9")
            expect(stderrLines.join("")).toContain("Logged in as new@example.com (org: New Org)")
        } finally {
            vi.useRealTimers()
        }
    })

    it("login --json streams verification then logged_in as NDJSON", async () => {
        vi.useFakeTimers()
        try {
            delete process.env["REPOBOT_API_KEY"]
            mockGraphqlResponse({
                createCliLogin: {
                    userCode: "WDJB-MJHT",
                    verificationUrl: "https://app.test/cli/login?code=WDJB-MJHT",
                    deviceCode: "rbd_poll_secret",
                    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
                    pollIntervalSeconds: 5,
                },
            })
            mockGraphqlResponse({
                pollCliLogin: {
                    status: "CLAIMED",
                    token: "rbk_fresh",
                    email: "new@example.com",
                    accountId: "acct_9",
                    accountName: "New Org",
                },
            })

            const resultPromise = run(["--json", "login"])
            await vi.advanceTimersByTimeAsync(5_000)
            const exitCode = await resultPromise

            expect(exitCode).toBe(0)
            const lines = stdoutLines
                .join("")
                .split("\n")
                .filter((line) => line.trim().length > 0)
                .map((line) => JSON.parse(line))
            expect(lines[0].event).toBe("verification")
            expect(lines[0].verificationUrl).toContain("code=WDJB-MJHT")
            expect(lines[1]).toEqual({
                event: "logged_in",
                email: "new@example.com",
                accountId: "acct_9",
                accountName: "New Org",
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it("login device flow surfaces denial as a failure", async () => {
        vi.useFakeTimers()
        try {
            delete process.env["REPOBOT_API_KEY"]
            mockGraphqlResponse({
                createCliLogin: {
                    userCode: "WDJB-MJHT",
                    verificationUrl: "https://app.test/cli/login?code=WDJB-MJHT",
                    deviceCode: "rbd_poll_secret",
                    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
                    pollIntervalSeconds: 5,
                },
            })
            mockGraphqlResponse({
                pollCliLogin: {
                    status: "DENIED",
                    token: null,
                    email: null,
                    accountId: null,
                    accountName: null,
                },
            })

            const resultPromise = run(["login"])
            await vi.advanceTimersByTimeAsync(5_000)
            const exitCode = await resultPromise

            expect(exitCode).toBe(1)
            expect(stderrLines.join("")).toContain("denied")
        } finally {
            vi.useRealTimers()
        }
    })

    it("orgs use persists the account and sends X-Repobot-Account", async () => {
        mockGraphqlResponse(currentUserData)
        const exitCode = await run(["orgs", "use", "acct_1"])

        expect(exitCode).toBe(0)
        expect(fetchMock.mock.calls[0]![1].headers["x-repobot-account"]).toBe("acct_1")
        const config = JSON.parse(
            readFileSync(process.env["REPOBOT_CONFIG_PATH"]!, "utf8"),
        )
        expect(config.accountId).toBe("acct_1")
    })

    it("maps FAILED_PRECONDITION GraphQL errors to exit code 4", async () => {
        mockGraphqlResponse(undefined, [
            {
                message: "Your plan does not include API access.",
                extensions: { code: "FAILED_PRECONDITION" },
            },
        ])
        const exitCode = await run(["projects", "list"])

        expect(exitCode).toBe(4)
        expect(stderrLines.join("")).toContain("does not include API access")
    })

    it("projects list renders a table without --json", async () => {
        mockGraphqlResponse({
            projects: {
                nodes: [
                    {
                        id: "prj_1",
                        accountId: "acct_1",
                        name: "storefront",
                        environmentCount: 2,
                        createdTime: "2026-07-01T00:00:00Z",
                    },
                ],
            },
        })
        const exitCode = await run(["projects", "list"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("storefront")
        expect(output).toContain("ID")
    })

    it("projects show renders the kernel staleness line (behind: both refs shown)", async () => {
        // The command fires the projects and kernel-status queries together,
        // in declaration order.
        mockGraphqlResponse({
            projects: {
                nodes: [
                    {
                        id: "prj_1",
                        accountId: "acct_1",
                        name: "storefront",
                        environmentCount: 2,
                        createdTime: "2026-07-01T00:00:00Z",
                    },
                ],
            },
        })
        mockGraphqlResponse({
            projectKernelStatus: {
                projectId: "prj_1",
                vendoredKernelRef: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                currentKernelRef: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                upToDate: false,
            },
        })
        const exitCode = await run(["projects", "show", "prj_1"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("storefront")
        // Commit distance is not computable platform-side; the two
        // identifiers are the honest surface.
        expect(output).toContain("behind — vendored aaaaaaaaaaaa, current bbbbbbbbbbbb")
    })

    it("projects show reports repos that predate kernel tracking honestly", async () => {
        mockGraphqlResponse({
            projects: {
                nodes: [
                    {
                        id: "prj_1",
                        accountId: "acct_1",
                        name: "storefront",
                        environmentCount: 2,
                        createdTime: "2026-07-01T00:00:00Z",
                    },
                ],
            },
        })
        mockGraphqlResponse({
            projectKernelStatus: {
                projectId: "prj_1",
                vendoredKernelRef: null,
                currentKernelRef: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                upToDate: null,
            },
        })
        const exitCode = await run(["projects", "show", "prj_1"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("unknown (repo predates tracking)")
    })

    it("projects show --json carries the kernel block", async () => {
        mockGraphqlResponse({
            projects: {
                nodes: [
                    {
                        id: "prj_1",
                        accountId: "acct_1",
                        name: "storefront",
                        environmentCount: 2,
                        createdTime: "2026-07-01T00:00:00Z",
                    },
                ],
            },
        })
        mockGraphqlResponse({
            projectKernelStatus: {
                projectId: "prj_1",
                vendoredKernelRef: "cccccccccccccccccccccccccccccccccccccccc",
                currentKernelRef: "cccccccccccccccccccccccccccccccccccccccc",
                upToDate: true,
            },
        })
        const exitCode = await run(["--json", "projects", "show", "prj_1"])

        expect(exitCode).toBe(0)
        const payload = JSON.parse(stdoutLines.join("")) as {
            id: string
            kernel: { upToDate: boolean }
        }
        expect(payload.id).toBe("prj_1")
        expect(payload.kernel.upToDate).toBe(true)
    })

    it("projects show takes --project like other commands, and refuses two different ids", async () => {
        mockGraphqlResponse({ projects: { nodes: [{ id: "prj_1", name: "storefront", environmentCount: 2, createdTime: "2026-07-01T00:00:00Z" }] } })
        mockGraphqlResponse({ projectKernelStatus: { projectId: "prj_1", vendoredKernelRef: "c", currentKernelRef: "c", upToDate: true } })
        expect(await run(["--json", "projects", "show", "--project", "prj_1"])).toBe(0)
        expect((JSON.parse(stdoutLines.join("")) as { id: string }).id).toBe("prj_1")
        expect(await run(["projects", "show", "prj_1", "--project", "prj_2"])).toBe(2)
    })

    it("deploy validates the target before calling the API", async () => {
        const exitCode = await run(["deploy", "--project", "prj_1", "--target", "staging"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("cicd --json prints the health snapshot", async () => {
        mockGraphqlResponse({
            cicdHealth: {
                projectId: "prj_1",
                overall: "ATTENTION",
                generatedAt: "2026-07-23T12:00:00Z",
                groups: [
                    {
                        id: "deploys",
                        title: "Deploys & Builds",
                        status: "ATTENTION",
                        checks: [
                            {
                                id: "deploy_env1",
                                label: "Development deploy",
                                detail: "Deploy in progress",
                                status: "ATTENTION",
                                url: null,
                            },
                        ],
                    },
                ],
            },
        })
        const exitCode = await run(["--json", "cicd", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        const payload = JSON.parse(stdoutLines.join("\n"))
        expect(payload.overall).toBe("ATTENTION")
        expect(payload.groups[0].checks[0].label).toBe("Development deploy")
    })

    it("cicd renders grouped checks and honors --fail-on", async () => {
        const failingHealth = {
            cicdHealth: {
                projectId: "prj_1",
                overall: "FAILING",
                generatedAt: "2026-07-23T12:00:00Z",
                groups: [
                    {
                        id: "ci",
                        title: "CI & Tests",
                        status: "FAILING",
                        checks: [
                            {
                                id: "ci_run",
                                label: "CI on default branch",
                                detail: "Concluded failure on a1b2c3d",
                                status: "FAILING",
                                url: "https://github.com/o/r/actions/runs/9",
                            },
                        ],
                    },
                ],
            },
        }
        mockGraphqlResponse(failingHealth)
        const okExit = await run(["cicd", "--project", "prj_1"])
        expect(okExit).toBe(0)
        const rendered = stdoutLines.join("\n")
        expect(rendered).toContain("CI & Tests — failing")
        expect(rendered).toContain("✗ CI on default branch: Concluded failure on a1b2c3d")
        expect(rendered).toContain("https://github.com/o/r/actions/runs/9")

        mockGraphqlResponse(failingHealth)
        const gatedExit = await run(["cicd", "--project", "prj_1", "--fail-on", "failing"])
        expect(gatedExit).toBe(1)
    })

    it("deploy --target production says up front that checks are red, then exits 1 with the CI_RED refusal", async () => {
        mockRedChecks()
        mockGraphqlResponse(undefined, [
            {
                message: "This environment works directly on the default branch, so there is nothing to review.",
                extensions: { code: "FAILED_PRECONDITION" },
            },
        ])
        const ciRed = {
            code: "CI_RED",
            branch: "main",
            headSha: "b1fbe5be".padEnd(40, "0"),
            workflow: "ci.yml",
            runId: "9",
            runUrl: "https://github.com/o/r/actions/runs/9",
            conclusion: "failure",
            failingJobs: [{ name: "Secret scan", url: null, failingSteps: ["Run gitleaks"] }],
            next: "spaceboy cicd --project prj_1",
        }
        mockGraphqlResponse(undefined, [
            {
                message: "Checks on main are red at b1fbe5b (https://github.com/o/r/actions/runs/9), so production was not deployed.",
                extensions: { code: "FAILED_PRECONDITION", ciRed },
            },
        ])

        const exitCode = await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("Checks on main are red (https://github.com/o/r/actions/runs/9)")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.details).toEqual(ciRed)
        // The message names the failing job and step, the run URL and the doc.
        expect(output.error.message).toContain("Secret scan (failed step: Run gitleaks)")
        expect(output.error.message).toContain("Run: https://github.com/o/r/actions/runs/9")
        expect(output.error.message).toContain("docs/project-checks.md")
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy cicd --project prj_1" })
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it("a paused organisation is refused at preflight with exit 5 and the stable code, never falling back", async () => {
        mockNoChecks()
        const customerCodePaused = { code: "CUSTOMER_CODE_PAUSED", path: "DEPLOY", contact: "support@spaceboy.ai" }
        const message =
            "New deploys are temporarily paused for this organisation while we complete a platform upgrade. " +
            "Nothing is wrong with your project. Contact support@spaceboy.ai."
        mockGraphqlResponse(undefined, [{ message, extensions: { code: "FAILED_PRECONDITION", customerCodePaused } }])

        const exitCode = await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])

        expect(exitCode).toBe(5)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error).toMatchObject({ message, exitCode: 5, code: "CUSTOMER_CODE_PAUSED", details: customerCodePaused })
        // The promotion's refusal is final: no fallback direct deploy is attempted.
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("deploy queues behind a deploy already running on the environment, then deploys and says the backend was unchanged", async () => {
        const busy = {
            code: "DEPLOY_IN_PROGRESS",
            deployId: "edp_busy",
            environmentId: "env_1",
            status: "RUNNING",
            stage: "DEPLOYING_BACKEND",
            trigger: "CLI_PUSH",
            branch: "main",
            commitSha: "abcdef1234567",
            createdTime: "2026-11-30T05:04:00Z",
            queuePosition: 1,
            next: "spaceboy deploy --project prj_1 --target development",
        }
        const deployRow = (id: string, status: string, extra: object = {}): object => ({
            id,
            projectId: "prj_1",
            environmentId: "env_1",
            environmentName: "Development",
            environmentMode: "DEVELOPMENT",
            status,
            stage: "FINALIZING",
            resultUrl: null,
            failureReason: null,
            createdTime: "2026-11-30T05:05:00Z",
            finishedAt: "2026-11-30T05:06:00Z",
            trigger: "CLI_DEPLOY",
            branch: "main",
            commitSha: "1234567abcdef",
            failureStage: null,
            failureClass: null,
            logCommand: null,
            backendOutcome: null,
            backendServingCommitSha: null,
            ...extra,
        })
        mockGraphqlResponse(undefined, [
            { message: "Another development deploy of this project is still in progress", extensions: { code: "FAILED_PRECONDITION", deployInProgress: busy } },
        ])
        mockGraphqlResponse({ environmentDeployById: deployRow("edp_busy", "SUCCEEDED") })
        mockGraphqlResponse({ userDidRequestEnvironmentDeploy: deployRow("edp_2", "QUEUED") })
        mockGraphqlResponse({
            environmentDeployById: deployRow("edp_2", "SUCCEEDED", { backendOutcome: "SKIPPED_UNCHANGED", backendServingCommitSha: "fedcba9876543" }),
        })

        const exitCode = await run(["deploy", "--project", "prj_1", "--target", "development"])

        expect(exitCode).toBe(0)
        const diagnostics = stderrLines.join("")
        expect(diagnostics).toContain("Another development deploy is in progress: edp_busy at abcdef1 is RUNNING (DEPLOYING_BACKEND), started by CLI_PUSH")
        expect(diagnostics).toContain("queued behind it (position 1)")
        expect(diagnostics).toContain("Deploy edp_busy finished SUCCEEDED; starting this deploy.")
        expect(diagnostics).toContain("Backend unchanged since fedcba9")
        // Both requests asked not to be attached to the running deploy, and named their trigger.
        const requests = fetchMock.mock.calls
            .map((call) => JSON.parse(call[1].body) as { query: string; variables: { input: Record<string, unknown> } })
            .filter((body) => body.query.includes("userDidRequestEnvironmentDeploy"))
        expect(requests).toHaveLength(2)
        for (const request of requests) {
            expect(request.variables.input).toMatchObject({ whenBusy: "REFUSE", trigger: "CLI_DEPLOY" })
        }
        expect(stdoutLines.join("")).toContain("CLI_DEPLOY")
    })

    it("deploy --no-wait does not queue: it exits 4 naming the running deploy and the command", async () => {
        const busy = {
            code: "DEPLOY_IN_PROGRESS",
            deployId: "edp_busy",
            environmentId: "env_1",
            status: "RUNNING",
            stage: "BUILDING",
            trigger: "AUTO_PRODUCTION",
            branch: "main",
            commitSha: null,
            createdTime: "2026-11-30T05:04:00Z",
            queuePosition: 1,
            next: "spaceboy deploy --project prj_1 --target development",
        }
        mockGraphqlResponse(undefined, [
            { message: "Another development deploy of this project is still in progress: edp_busy", extensions: { code: "FAILED_PRECONDITION", deployInProgress: busy } },
        ])
        const exitCode = await run(["--json", "deploy", "--project", "prj_1", "--target", "development", "--no-wait"])
        expect(exitCode).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error).toMatchObject({ code: "DEPLOY_IN_PROGRESS", exitCode: 4, details: { deployId: "edp_busy" } })
    })

    it("deploy --no-wait falls back to a direct deploy when there is nothing to review", async () => {
        // Production first reads the checks on main, then attempts an
        // agent-automated promotion; the API declines (no environment
        // branch), so the direct deploy runs.
        mockNoChecks()
        mockGraphqlResponse(undefined, [
            {
                message: "This environment works directly on the default branch, so there is nothing to review.",
                extensions: { code: "FAILED_PRECONDITION" },
            },
        ])
        mockGraphqlResponse({
            userDidRequestEnvironmentDeploy: {
                id: "edp_1",
                projectId: "prj_1",
                environmentName: "Production",
                environmentMode: "PRODUCTION",
                status: "QUEUED",
                stage: null,
                resultUrl: null,
                failureReason: null,
                createdTime: "2026-07-18T00:00:00Z",
                finishedAt: null,
            },
        })
        const exitCode = await run([
            "--json",
            "deploy",
            "--project",
            "prj_1",
            "--target",
            "production",
            "--no-wait",
        ])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.id).toBe("edp_1")
        expect(output.status).toBe("QUEUED")
        const promotionBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(promotionBody.query).toContain("userDidRequestRepoPromotion")
        const deployBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(deployBody.variables.input.target).toBe("PRODUCTION")
    })

    it("deploy --no-wait routes production through the promotion pipeline", async () => {
        mockNoChecks()
        mockGraphqlResponse({
            userDidRequestRepoPromotion: {
                id: "rpm_1",
                projectId: "prj_1",
                sourceEnvironmentId: "env_1",
                sourceBranch: "env/dev-agent",
                targetBranch: "main",
                origin: "CLI",
                status: "QUEUED",
                prNumber: null,
                prUrl: null,
                reviewCycles: 0,
                verdict: null,
                reviewSummary: null,
                mergeCommitSha: null,
                environmentDeployId: null,
                failureReason: null,
                createdTime: "2026-07-18T00:00:00Z",
                finishedAt: null,
            },
        })
        const exitCode = await run([
            "--json",
            "deploy",
            "--project",
            "prj_1",
            "--target",
            "production",
            "--no-wait",
        ])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.id).toBe("rpm_1")
        expect(output.status).toBe("QUEUED")
        expect(fetchMock).toHaveBeenCalledTimes(2)
        const body = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(body.variables.input.origin).toBe("CLI")
        expect(stderrLines.join("")).toContain("review agent")
    })

    it("deploy fails with the review summary when the promotion is rejected", async () => {
        mockNoChecks()
        mockGraphqlResponse({
            userDidRequestRepoPromotion: {
                id: "rpm_2",
                projectId: "prj_1",
                sourceEnvironmentId: "env_1",
                sourceBranch: "env/dev-agent",
                targetBranch: "main",
                origin: "CLI",
                status: "QUEUED",
                prNumber: null,
                prUrl: null,
                reviewCycles: 0,
                verdict: null,
                reviewSummary: null,
                mergeCommitSha: null,
                environmentDeployId: null,
                failureReason: null,
                createdTime: "2026-07-18T00:00:00Z",
                finishedAt: null,
            },
        })
        const rejected = {
            id: "rpm_2",
            projectId: "prj_1",
            sourceEnvironmentId: "env_1",
            sourceBranch: "env/dev-agent",
            targetBranch: "main",
            origin: "CLI",
            status: "REJECTED",
            prNumber: 7,
            prUrl: "https://github.com/acme/app/pull/7",
            reviewCycles: 2,
            verdict: "CHANGES_REQUESTED",
            reviewSummary: "Null deref in checkout",
            mergeCommitSha: null,
            environmentDeployId: null,
            failureReason: null,
            createdTime: "2026-07-18T00:00:00Z",
            finishedAt: "2026-07-18T00:05:00Z",
        }
        // First wait poll: promotion + events in parallel.
        mockGraphqlResponse({ repoPromotionById: rejected })
        mockGraphqlResponse({
            repoPromotionEvents: [
                {
                    id: "rpe_1",
                    promotionId: "rpm_2",
                    kind: "REVIEW_COMPLETED",
                    message: "Review requested changes",
                    metadata: null,
                    createdTime: "2026-07-18T00:04:00Z",
                },
            ],
        })
        const exitCode = await run(["deploy", "--project", "prj_1", "--target", "production"])

        expect(exitCode).toBe(1)
        const stderr = stderrLines.join("")
        expect(stderr).toContain("requested changes")
        expect(stderr).toContain("https://github.com/acme/app/pull/7")
        expect(stderr).toContain("Null deref in checkout")
    })

    const customDomainFixture = {
        id: "cdm_1",
        accountId: "acct_1",
        projectId: "prj_1",
        projectName: "storefront",
        environmentId: "env_prod",
        environmentName: "Production",
        hostname: "app.example.com",
        status: "PENDING_VERIFICATION",
        verificationRecordName: "_repobot-verify.app.example.com",
        verificationRecordValue: "repobot-verify=tok123",
        dnsVerified: false,
        lbIpAddress: "203.0.113.9",
        platformHostname: "storefront.sites.example.test",
        errorMessage: null,
        lastCheckedAt: null,
        createdTime: "2026-07-18T00:00:00Z",
    }

    const linkableEnvironmentFixture = {
        environmentId: "env_prod",
        environmentName: "Production",
        environmentMode: "PRODUCTION",
        projectId: "prj_1",
        projectName: "storefront",
        hostingUrl: "https://storefront.sites.example.test",
    }

    it("domains add resolves the environment and prints both DNS records", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: { domains: [], linkableEnvironments: [linkableEnvironmentFixture] },
        })
        mockGraphqlResponse({ userDidAddCustomDomain: customDomainFixture })
        const exitCode = await run([
            "--json",
            "domains",
            "add",
            "app.example.com",
            "--project",
            "prj_1",
        ])

        expect(exitCode).toBe(0)
        const addBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(addBody.query).toContain("userDidAddCustomDomain")
        expect(addBody.variables.input.environmentId).toBe("env_prod")
        expect(addBody.variables.input.hostname).toBe("app.example.com")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.hostname).toBe("app.example.com")
        const stderr = stderrLines.join("")
        expect(stderr).toContain("_repobot-verify.app.example.com")
        expect(stderr).toContain("repobot-verify=tok123")
        expect(stderr).toContain("storefront.sites.example.test")
        expect(stderr).toContain("203.0.113.9")
        expect(stderr).toContain("spaceboy domains check app.example.com --wait")
    })

    it("domains primary warns, then switches the primary domain", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: {
                domains: [
                    { ...customDomainFixture, status: "ACTIVE", isPrimary: true },
                    { ...customDomainFixture, id: "cdm_2", hostname: "other.example.com", status: "ACTIVE", isPrimary: false },
                ],
                linkableEnvironments: [],
            },
        })
        mockGraphqlResponse({
            userDidSetPrimaryCustomDomain: {
                ...customDomainFixture,
                id: "cdm_2",
                hostname: "other.example.com",
                status: "ACTIVE",
                isPrimary: true,
            },
        })
        const exitCode = await run([
            "--json",
            "domains",
            "primary",
            "other.example.com",
            "--project",
            "prj_1",
            "--target",
            "production",
        ])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(body.query).toContain("userDidSetPrimaryCustomDomain")
        expect(body.variables.input.customDomainId).toBe("cdm_2")
        const stderr = stderrLines.join("")
        expect(stderr).toContain("will change to https://other.example.com")
        expect(JSON.parse(stdoutLines.join("")).isPrimary).toBe(true)
    })

    it("domains primary is a no-op for the current primary", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: {
                domains: [{ ...customDomainFixture, status: "ACTIVE", isPrimary: true }],
                linkableEnvironments: [],
            },
        })
        const exitCode = await run(["domains", "primary", "app.example.com"])
        expect(exitCode).toBe(0)
        expect(fetchMock.mock.calls).toHaveLength(2)
        expect(stderrLines.join("")).toContain("already the primary")
    })

    it("domains list marks the primary domain", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: {
                domains: [{ ...customDomainFixture, status: "ACTIVE", isPrimary: true }],
                linkableEnvironments: [],
            },
        })
        const exitCode = await run(["domains", "list"])
        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("primary")
    })

    it("domains add explains when the project has no deployed environment", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ customDomains: { domains: [], linkableEnvironments: [] } })
        const exitCode = await run(["domains", "add", "app.example.com", "--project", "prj_1"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("Deploy it first")
    })

    it("domains check re-prints the missing DNS record while pending", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: {
                domains: [customDomainFixture],
                linkableEnvironments: [],
            },
        })
        mockGraphqlResponse({
            userDidCheckCustomDomain: {
                ...customDomainFixture,
                status: "PENDING_DNS",
                dnsVerified: true,
                lastCheckedAt: "2026-07-18T00:01:00Z",
            },
        })
        const exitCode = await run(["domains", "check", "app.example.com"])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("PENDING_DNS")
        const stderr = stderrLines.join("")
        expect(stderr).toContain("Ownership verified")
        expect(stderr).toContain("203.0.113.9")
        // Verified domains no longer need the TXT instruction.
        expect(stderr).not.toContain("repobot-verify=tok123")
    })

    it("domains check --wait reports success when the domain is active", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: { domains: [customDomainFixture], linkableEnvironments: [] },
        })
        mockGraphqlResponse({
            userDidCheckCustomDomain: {
                ...customDomainFixture,
                status: "ACTIVE",
                dnsVerified: true,
                lastCheckedAt: "2026-07-18T00:01:00Z",
            },
        })
        const exitCode = await run(["--json", "domains", "check", "app.example.com", "--wait"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.status).toBe("ACTIVE")
        expect(stderrLines.join("")).toContain("is live")
    })

    it("domains check fails cleanly for unknown hostnames", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ customDomains: { domains: [], linkableEnvironments: [] } })
        const exitCode = await run(["domains", "check", "missing.example.com"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain('No custom domain "missing.example.com"')
    })

    it("domains list --json emits domains and linkable environments", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: {
                domains: [customDomainFixture],
                linkableEnvironments: [linkableEnvironmentFixture],
            },
        })
        const exitCode = await run(["--json", "domains", "list"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.domains[0].hostname).toBe("app.example.com")
        expect(output.linkableEnvironments[0].environmentId).toBe("env_prod")
    })

    it("domains remove resolves the hostname and confirms the release", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            customDomains: { domains: [customDomainFixture], linkableEnvironments: [] },
        })
        mockGraphqlResponse({ userDidRemoveCustomDomain: customDomainFixture })
        const exitCode = await run(["domains", "remove", "app.example.com"])

        expect(exitCode).toBe(0)
        const removeBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(removeBody.query).toContain("userDidRemoveCustomDomain")
        expect(removeBody.variables.input.customDomainId).toBe("cdm_1")
        expect(stderrLines.join("")).toContain("no longer serves storefront/Production")
    })

    const iosBuildFixture = {
        id: "iab_1",
        projectId: "prj_1",
        environmentId: "env_dev",
        environmentName: "Development",
        kind: "TESTFLIGHT",
        status: "QUEUED",
        stage: null,
        stageHistory: [],
        githubRunUrl: null,
        testflightUrl: null,
        failureReason: null,
        createdTime: "2026-07-18T00:00:00Z",
        finishedAt: null,
    }

    it("build validates the platform before calling the API", async () => {
        const exitCode = await run(["build", "windows", "--project", "prj_1"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("build validates the kind before calling the API", async () => {
        const exitCode = await run([
            "build",
            "ios",
            "--project",
            "prj_1",
            "--kind",
            "simulator",
        ])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("testflight")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("build ios --no-wait queues a TestFlight build by default", async () => {
        mockGraphqlResponse({ userDidRequestIosBuild: iosBuildFixture })
        const exitCode = await run([
            "--json",
            "build",
            "ios",
            "--project",
            "prj_1",
            "--no-wait",
        ])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.query).toContain("userDidRequestIosBuild")
        expect(body.variables.input.kind).toBe("TESTFLIGHT")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.id).toBe("iab_1")
        expect(output.status).toBe("QUEUED")
    })

    it("build ios waits for the terminal state and prints the TestFlight link", async () => {
        mockGraphqlResponse({ userDidRequestIosBuild: iosBuildFixture })
        // First wait poll finds the finished build, so the loop exits without
        // sleeping (polling is also what advances the backend state machine).
        mockGraphqlResponse({
            iosBuildById: {
                ...iosBuildFixture,
                status: "SUCCEEDED",
                stage: "PUBLISHING",
                testflightUrl: "https://testflight.apple.com/join/abc123",
                finishedAt: "2026-07-18T00:10:00Z",
            },
        })
        const exitCode = await run(["build", "ios", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        const pollBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(pollBody.query).toContain("iosBuildById")
        const stderr = stderrLines.join("")
        expect(stderr).toContain("SUCCEEDED (PUBLISHING)")
        expect(stderr).toContain("https://testflight.apple.com/join/abc123")
        expect(stdoutLines.join("")).toContain("SUCCEEDED")
    })

    it("build ios prints what a build of an own bundle ID skipped (no public link)", async () => {
        mockGraphqlResponse({ userDidRequestIosBuild: iosBuildFixture })
        mockGraphqlResponse({
            iosBuildById: {
                ...iosBuildFixture,
                status: "SUCCEEDED",
                stage: "PUBLISHING",
                testflightUrl: null,
                notice: "com.example.fieldnotes is your own bundle ID, so this build changed nothing on the app in App Store Connect.",
                finishedAt: "2026-07-18T00:10:00Z",
            },
        })
        expect(await run(["build", "ios", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(fetchMock.mock.calls[1]![1].body).query).toContain("notice")
        expect(stdoutLines.join("") + stderrLines.join("")).toContain("Skipped: com.example.fieldnotes is your own bundle ID")
    })

    it("build android fails with the failure reason", async () => {
        mockGraphqlResponse({
            userDidRequestAndroidBuild: {
                ...iosBuildFixture,
                id: "adb_1",
                kind: "APK",
                status: "FAILED",
                failureReason: "Gradle build failed.",
                testflightUrl: undefined,
                apkDownloadUrl: null,
            },
        })
        const exitCode = await run(["build", "android", "--project", "prj_1"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("Gradle build failed.")
    })

    it("build ios states the per-minute price back where builds are charged per minute: exit 4, the price and the full command in --json, nothing started", async () => {
        const nextCommand = "spaceboy build ios --project prj_1 --confirm-charge 0.12"
        mockGraphqlResponse(null, [
            {
                message: `An iOS build costs $0.12 a minute of macOS runner time ... Nothing was charged. Re-run with --confirm-charge 0.12 to start it: ${nextCommand}`,
                extensions: {
                    code: "FAILED_PRECONDITION",
                    usageBilling: { code: "CHARGE_CONFIRMATION_REQUIRED", projectId: "prj_1", amountUsd: 0.12, currency: "usd", interval: "minute", maxMinutes: 60, maxChargeUsd: 7.2, nextCommand },
                },
            },
        ])
        const exitCode = await run(["--json", "build", "ios", "--project", "prj_1", "--no-wait"])

        expect(exitCode).toBe(4)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.variables.input).not.toHaveProperty("confirmChargeUsd")
        const error = JSON.parse(stdoutLines.join("") || stderrLines.join(""))
        const text = JSON.stringify(error)
        expect(text).toContain("CHARGE_CONFIRMATION_REQUIRED")
        expect(text).toContain('"amountUsd":0.12')
        expect(text).toContain('"interval":"minute"')
        expect(text).toContain('"maxChargeUsd":7.2')
        expect(text).toContain(nextCommand)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("build ios --confirm-charge sends the stated price and says what it is charged at", async () => {
        mockGraphqlResponse({ userDidRequestIosBuild: iosBuildFixture })
        const exitCode = await run(["build", "ios", "--project", "prj_1", "--no-wait", "--confirm-charge", "0.12"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.variables.input.confirmChargeUsd).toBe(0.12)
        expect(stderrLines.join("")).toContain("Charged at $0.12 a minute of runner time")
    })

    it("build --confirm-charge refuses anything but a dollar amount, before calling the API", async () => {
        for (const value of ["12c", "-1", "0", "0.125", "abc"]) {
            expect(await run(["build", "android", "--project", "prj_1", "--confirm-charge", value])).toBe(2)
        }
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("build with too few paid credits exits 4 with the top-up command", async () => {
        mockGraphqlResponse(null, [
            {
                message: "An Android build costs $0.02 a minute and can run up to 30 minutes, so it needs $0.60 of paid credits set aside before it starts; you have $0.10 available for builds. Add credits with `spaceboy topup <amount>`, then start the build again. Nothing was charged.",
                extensions: { code: "RESOURCE_EXHAUSTED", usageBilling: { code: "BUILD_CREDITS_REQUIRED", projectId: "prj_1", neededUsd: 0.6, nextCommand: "spaceboy topup" } },
            },
        ])
        const exitCode = await run(["--json", "build", "android", "--project", "prj_1", "--confirm-charge", "0.02"])

        expect(exitCode).toBe(4)
        expect(stdoutLines.join("") + stderrLines.join("")).toContain("BUILD_CREDITS_REQUIRED")
    })

    it("build refused for credits keeps its code, exit 4, amounts and top-up command (no generic enrichment)", async () => {
        const message =
            "An iOS build costs $0.12 a minute and can run up to 60 minutes, so it needs $7.20 of paid credits set aside before it starts; you have $0.00 available for builds. Add credits with `spaceboy topup 10`, then start the build again. Nothing was charged."
        mockGraphqlResponse(null, [
            {
                message,
                extensions: {
                    code: "RESOURCE_EXHAUSTED",
                    // The real server also attaches the balance (which counts granted credit).
                    usage: { creditBalanceUsd: 2, planCreditBalanceUsd: 0, minimumTopUpUsd: 10, maximumTopUpUsd: 1000, hasSavedPaymentMethod: false },
                    usageBilling: { code: "BUILD_CREDITS_REQUIRED", projectId: "prj_1", neededUsd: 7.2, availableUsd: 0, nextCommand: "spaceboy topup 10" },
                },
            },
        ])
        const exitCode = await run(["--json", "build", "ios", "--project", "prj_1", "--confirm-charge", "0.12"])

        expect(exitCode).toBe(4)
        // One request only: no usage-summary or checkout follow-up.
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const error = JSON.parse(stdoutLines.join("")).error
        expect(error.code).toBe("BUILD_CREDITS_REQUIRED")
        expect(error.action).toEqual({ kind: "run_command", value: "spaceboy topup 10" })
        expect(error.details.usageBilling).toMatchObject({ neededUsd: 7.2, availableUsd: 0 })
        expect(error.message).not.toContain("$2.00")
        expect(stderrLines.join("")).toContain("$0.00 available for builds")
    })

    it("build refused for credits by a server that sends a bare top-up command gets the amount filled in", async () => {
        mockGraphqlResponse(null, [
            {
                message: "An iOS build needs $7.20 of paid credits set aside; you have $0.00 available for builds.",
                extensions: { code: "RESOURCE_EXHAUSTED", usageBilling: { code: "BUILD_CREDITS_REQUIRED", projectId: "prj_1", neededUsd: 7.2, nextCommand: "spaceboy topup" } },
            },
        ])
        expect(await run(["build", "ios", "--project", "prj_1", "--confirm-charge", "0.12"])).toBe(4)
        expect(stderrLines.join("")).toContain("`spaceboy topup 10`")
    })

    it("platforms enable ios turns the platform on and prints the credentials and the priced first build", async () => {
        mockGraphqlResponse({ setProjectPlatform: { projectId: "prj_1", platforms: ["WEB", "IOS"], hasIosApp: true, hasAndroidApp: false } })
        expect(await run(["platforms", "enable", "ios", "--project", "prj_1"])).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.variables.input).toMatchObject({ projectId: "prj_1", platform: "IOS", enabled: true })
        const output = stdoutLines.join("") + stderrLines.join("")
        expect(output).toContain("iOS enabled")
        expect(output).toContain("WEB, IOS")
        expect(output).toContain("spaceboy integrations apple connect")
        expect(output).toContain("spaceboy build ios --confirm-charge 0.12")
    })

    it("platforms disable android --json reports the result and no next steps; unknown platforms are usage errors", async () => {
        mockGraphqlResponse({ setProjectPlatform: { projectId: "prj_1", platforms: ["WEB"], hasIosApp: false, hasAndroidApp: false } })
        expect(await run(["--json", "platforms", "disable", "android", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toEqual({ projectId: "prj_1", platform: "ANDROID", enabled: false, platforms: ["WEB"], manifest: "repobot.deploy.json", next: [] })
        fetchMock.mockClear()
        expect(await run(["platforms", "enable", "web", "--project", "prj_1"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("build-logs prints the latest build's log, and the note when there is none", async () => {
        mockGraphqlResponse({ androidBuilds: [{ ...iosBuildFixture, id: "adb_9", kind: "APK", apkDownloadUrl: null, testflightUrl: undefined }] })
        mockGraphqlResponse({
            androidBuildLog: { buildId: "adb_9", available: true, text: "step 1\nerror: keystore not found", truncated: false, failedSteps: ["Build"], note: null },
        })
        expect(await run(["build-logs", "android", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(fetchMock.mock.calls[1]![1].body).variables.input).toEqual({ buildId: "adb_9" })
        expect(stdoutLines.join("")).toContain("error: keystore not found")
        expect(stderrLines.join("")).toContain("Failed step: Build")

        stdoutLines.length = 0
        mockGraphqlResponse({
            iosBuildLog: { buildId: "iab_1", available: false, text: "", truncated: false, failedSteps: [], note: "The build has not started on a runner yet; its log appears once it does." },
        })
        expect(await run(["--json", "build-logs", "ios", "--build", "iab_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ buildId: "iab_1", available: false })
    })

    it("builds lists recent builds as a table", async () => {
        mockGraphqlResponse({
            androidBuilds: [
                {
                    ...iosBuildFixture,
                    id: "adb_2",
                    kind: "APK",
                    status: "SUCCEEDED",
                    stage: "PUBLISHING",
                    apkDownloadUrl: "https://storage.example/apk",
                    testflightUrl: undefined,
                },
            ],
        })
        const exitCode = await run(["builds", "android", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.query).toContain("androidBuilds")
        const output = stdoutLines.join("")
        expect(output).toContain("adb_2")
        expect(output).toContain("SUCCEEDED/PUBLISHING")
    })

    it("builds and build-logs say whose side a failed build failed on", async () => {
        mockGraphqlResponse({
            androidBuilds: [
                { ...iosBuildFixture, id: "adb_3", kind: "APK", status: "FAILED", stage: "BUILDING", apkDownloadUrl: null, testflightUrl: undefined, failureClass: "PLATFORM" },
                { ...iosBuildFixture, id: "adb_4", kind: "APK", status: "FAILED", stage: "BUILDING", apkDownloadUrl: null, testflightUrl: undefined, failureClass: "CUSTOMER" },
            ],
        })
        expect(await run(["builds", "android", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(fetchMock.mock.calls[0]![1].body).query).toContain("failureClass")
        const output = stdoutLines.join("")
        expect(output).toContain("failed: a step of Spaceboy's, not your project")
        expect(output).toContain("failed: the project's own build")

        stdoutLines.length = 0
        mockGraphqlResponse({
            androidBuildLog: { buildId: "adb_3", available: true, text: "ok", truncated: false, failedSteps: ["Stamp app icon"], note: null, failureClass: "PLATFORM" },
        })
        expect(await run(["build-logs", "android", "--build", "adb_3"])).toBe(0)
        expect(stderrLines.join("")).toContain("Failed on: a step of Spaceboy's, not your project (PLATFORM)")
    })

    it("agent message sends the prompt once the session is ready", async () => {
        // resolveEnvironment → environments query
        mockGraphqlResponse({
            environments: {
                nodes: [
                    {
                        id: "env_1",
                        projectId: "prj_1",
                        name: "Sandbox",
                        mode: "SANDBOX",
                        isDefault: true,
                    },
                ],
            },
        })
        // launch session → already READY
        mockGraphqlResponse({
            userDidLaunchVibeSession: {
                id: "vss_1",
                environmentId: "env_1",
                status: "READY",
                bootstrapStage: null,
                estimatedSecondsRemaining: null,
                failureReason: null,
                createdTime: "2026-07-18T00:00:00Z",
            },
        })
        // send message
        mockGraphqlResponse({
            sendChatMessage: {
                conversation: { id: "cnv_1", title: null },
                userMessage: {
                    id: "msg_1",
                    conversationId: "cnv_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "build a todo app",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
                assistantMessage: {
                    id: "msg_2",
                    conversationId: "cnv_1",
                    role: "ASSISTANT",
                    status: "STREAMING",
                    text: "",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
            },
        })
        // first poll → assistant COMPLETE
        mockGraphqlResponse({
            chatMessages: [
                {
                    id: "msg_2",
                    conversationId: "cnv_1",
                    role: "ASSISTANT",
                    status: "COMPLETE",
                    text: "Done. I created the todo app.",
                    error: null,
                    commitSha: "abc123",
                    createdTime: "2026-07-18T00:00:00Z",
                },
            ],
        })
        // confirmation-card sweep after the reply → none proposed
        mockGraphqlResponse({ chatAgentActions: [] })

        const exitCode = await run([
            "--json",
            "agent",
            "message",
            "build a todo app",
            "--project",
            "prj_1",
        ])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.conversationId).toBe("cnv_1")
        expect(output.message.status).toBe("COMPLETE")
        expect(output.message.text).toContain("todo app")
        expect(output.actions).toEqual([])
        // The CLI never stops the session: a headless session sleeps itself
        // 2 minutes after its work goes quiet (the runtime's headless tail).
        const queries = fetchMock.mock.calls.map(
            (call) => (JSON.parse(call[1].body) as { query: string }).query,
        )
        expect(queries.some((query) => query.includes("userDidStopVibeSession"))).toBe(false)
    })

    it("agent message --track mirrors the run as a CLI-origin tracked task", async () => {
        // resolveEnvironment → environments query
        mockGraphqlResponse({
            environments: {
                nodes: [
                    {
                        id: "env_1",
                        projectId: "prj_1",
                        name: "Sandbox",
                        mode: "SANDBOX",
                        isDefault: true,
                    },
                ],
            },
        })
        // launch session → already READY
        mockGraphqlResponse({
            userDidLaunchVibeSession: {
                id: "vss_1",
                environmentId: "env_1",
                status: "READY",
                bootstrapStage: null,
                estimatedSecondsRemaining: null,
                failureReason: null,
                createdTime: "2026-07-18T00:00:00Z",
            },
        })
        // send message
        mockGraphqlResponse({
            sendChatMessage: {
                conversation: { id: "cnv_1", title: null },
                userMessage: {
                    id: "msg_1",
                    conversationId: "cnv_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "tighten the empty states",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
                assistantMessage: {
                    id: "msg_2",
                    conversationId: "cnv_1",
                    role: "ASSISTANT",
                    status: "STREAMING",
                    text: "",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
            },
        })
        // trackWorkspaceRun → the mirrored task
        mockGraphqlResponse({
            trackWorkspaceRun: {
                id: "atk_1",
                kind: "WORKSPACE_TASK",
                origin: "CLI",
                label: "tighten the empty states",
                status: "RUNNING",
                rawStatus: "RUNNING",
                stage: "Agent working",
                projectId: "prj_1",
                environmentId: "env_1",
                workspaceConversationId: "cnv_1",
                resultSummary: null,
                costEstimateUsd: null,
                agentNarration: null,
                agentSteps: [],
                cancelRequested: false,
                createdTime: "2026-07-18T00:00:00Z",
                startedAt: "2026-07-18T00:00:00Z",
                finishedAt: null,
            },
        })

        const exitCode = await run([
            "--json",
            "agent",
            "message",
            "tighten the empty states",
            "--project",
            "prj_1",
            "--track",
            "--no-wait",
        ])

        expect(exitCode).toBe(0)
        const trackBody = JSON.parse(fetchMock.mock.calls[3]![1].body)
        expect(trackBody.variables.input.conversationId).toBe("cnv_1")
        expect(trackBody.variables.input.label).toBe("tighten the empty states")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.conversationId).toBe("cnv_1")
        expect(output.trackedTaskId).toBe("atk_1")
    })

    it("task mints a CLI-origin workspace task and points at tasks watch", async () => {
        mockGraphqlResponse({
            launchProjectTask: {
                id: "atk_9",
                kind: "WORKSPACE_TASK",
                origin: "CLI",
                label: "Add a settings page",
                status: "QUEUED",
                rawStatus: "QUEUED",
                stage: "Queued",
                projectId: "prj_1",
                environmentId: null,
                workspaceConversationId: null,
                resultSummary: null,
                costEstimateUsd: null,
                agentNarration: null,
                agentSteps: [],
                cancelRequested: false,
                createdTime: "2026-07-18T00:00:00Z",
                startedAt: null,
                finishedAt: null,
            },
        })

        const exitCode = await run([
            "--json",
            "task",
            "Add a settings page",
            "--project",
            "prj_1",
        ])

        expect(exitCode).toBe(0)
        const launchBody = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(launchBody.variables.input.kind).toBe("WORKSPACE_TASK")
        expect(launchBody.variables.input.origin).toBe("CLI")
        expect(launchBody.variables.input.prompt).toBe("Add a settings page")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.id).toBe("atk_9")
    })

    it("tasks list prints the account's active tasks", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            accountActivity: {
                tasks: [
                    {
                        id: "atk_1",
                        kind: "WORKSPACE_TASK",
                        origin: "SLACK",
                        label: "Fix the deploy",
                        status: "RUNNING",
                        rawStatus: "RUNNING",
                        stage: "Agent working",
                        projectId: "prj_1",
                        environmentId: "env_1",
                        workspaceConversationId: "cnv_1",
                        resultSummary: null,
                        costEstimateUsd: null,
                        agentNarration: null,
                        agentSteps: [],
                        cancelRequested: false,
                        createdTime: "2026-07-18T00:00:00Z",
                        startedAt: "2026-07-18T00:00:00Z",
                        finishedAt: null,
                    },
                ],
            },
        })

        const exitCode = await run(["tasks", "list"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("atk_1")
        expect(output).toContain("SLACK")
        expect(output).toContain("Fix the deploy")
        // The list defaults to a 24h finished-tasks window so a completed
        // task never just vanishes.
        const listBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(listBody.variables.input.includeFinishedWithinHours).toBe(24)
    })

    it("tasks list surfaces a recently finished task with its finish time (no vanishing)", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            accountActivity: {
                tasks: [
                    {
                        id: "atk_done",
                        kind: "WORKSPACE_TASK",
                        origin: "CLI",
                        label: "Ship the landing page",
                        status: "COMPLETED",
                        rawStatus: "COMPLETED",
                        stage: "Done",
                        projectId: "prj_1",
                        environmentId: "env_1",
                        workspaceConversationId: "cnv_1",
                        resultSummary: "Shipped.",
                        costEstimateUsd: null,
                        agentNarration: null,
                        agentSteps: [],
                        ciVerification: null,
                        cancelRequested: false,
                        createdTime: "2026-07-18T00:00:00Z",
                        startedAt: "2026-07-18T00:00:00Z",
                        finishedAt: "2026-07-18T00:05:00Z",
                    },
                ],
            },
        })

        const exitCode = await run(["tasks", "list", "--recent-hours", "48"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("atk_done")
        expect(output).toContain("COMPLETED")
        // The FINISHED column carries the terminal timestamp.
        expect(output).toContain("2026-07-18T00:05:00Z")
        const listBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(listBody.variables.input.includeFinishedWithinHours).toBe(48)
    })

    it("tasks show prints the per-task repo-CI verdict when present", async () => {
        mockGraphqlResponse({
            trackedTask: {
                id: "atk_ci",
                kind: "WORKSPACE_TASK",
                origin: "CLI",
                label: "Wire up billing",
                status: "COMPLETED",
                rawStatus: "COMPLETED",
                stage: "Done",
                projectId: "prj_1",
                environmentId: "env_1",
                workspaceConversationId: "cnv_1",
                resultSummary: "Merged.",
                costEstimateUsd: null,
                agentNarration: null,
                agentSteps: [],
                ciVerification: { state: "GREEN", mergeCommitSha: "abcdef1234567890" },
                cancelRequested: false,
                createdTime: "2026-07-18T00:00:00Z",
                startedAt: "2026-07-18T00:00:00Z",
                finishedAt: "2026-07-18T00:05:00Z",
            },
        })
        mockGraphqlResponse({ trackedTaskEvents: [] })

        const exitCode = await run(["tasks", "show", "atk_ci"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("repo CI:")
        expect(output).toContain("green on abcdef1")
    })

    it("tasks watch follows a task to its terminal status", async () => {
        const completedTask = {
            id: "atk_1",
            kind: "WORKSPACE_TASK",
            origin: "CLI",
            label: "Add a settings page",
            status: "COMPLETED",
            rawStatus: "COMPLETED",
            stage: "Done",
            projectId: "prj_1",
            environmentId: "env_1",
            workspaceConversationId: "cnv_1",
            resultSummary: "Settings page added.",
            costEstimateUsd: null,
            agentNarration: null,
            agentSteps: [],
            cancelRequested: false,
            createdTime: "2026-07-18T00:00:00Z",
            startedAt: "2026-07-18T00:00:00Z",
            finishedAt: "2026-07-18T00:05:00Z",
        }
        mockGraphqlResponse({ trackedTask: completedTask })
        mockGraphqlResponse({
            trackedTaskEvents: [
                {
                    id: "ate_1",
                    kind: "TASK_COMPLETED",
                    message: "Settings page added.",
                    metadataJson: null,
                    createdTime: "2026-07-18T00:05:00Z",
                },
            ],
        })

        const exitCode = await run(["--json", "tasks", "watch", "atk_1"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.status).toBe("COMPLETED")
        expect(output.resultSummary).toBe("Settings page added.")
    })

    it("agent message --file uploads the asset and attaches it", async () => {
        const imagePath = join(configDir, "mock.png")
        writeFileSync(imagePath, Buffer.from("png-bytes"))

        // resolveEnvironment → environments query
        mockGraphqlResponse({
            environments: {
                nodes: [
                    {
                        id: "env_1",
                        projectId: "prj_1",
                        name: "Sandbox",
                        mode: "SANDBOX",
                        isDefault: true,
                    },
                ],
            },
        })
        // createAccountAssetUpload
        mockGraphqlResponse({
            createAccountAssetUpload: {
                asset: { id: "aas_1", name: "mock.png", contentType: "image/png" },
                uploadUrl: "https://storage.test/upload/aas_1",
            },
        })
        // signed-URL PUT of the bytes
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200 })
        // finalizeAccountAsset
        mockGraphqlResponse({
            finalizeAccountAsset: {
                id: "aas_1",
                name: "mock.png",
                contentType: "image/png",
                status: "READY",
            },
        })
        // launch session → already READY
        mockGraphqlResponse({
            userDidLaunchVibeSession: {
                id: "vss_1",
                environmentId: "env_1",
                status: "READY",
                bootstrapStage: null,
                estimatedSecondsRemaining: null,
                failureReason: null,
                createdTime: "2026-07-18T00:00:00Z",
            },
        })
        // send message
        mockGraphqlResponse({
            sendChatMessage: {
                conversation: { id: "cnv_1", title: null },
                userMessage: {
                    id: "msg_1",
                    conversationId: "cnv_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "match this mockup",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
                assistantMessage: {
                    id: "msg_2",
                    conversationId: "cnv_1",
                    role: "ASSISTANT",
                    status: "STREAMING",
                    text: "",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
            },
        })

        const exitCode = await run([
            "agent",
            "message",
            "match this mockup",
            "--project",
            "prj_1",
            "--file",
            imagePath,
            "--no-wait",
        ])

        expect(exitCode).toBe(0)

        // The bytes went to the signed URL with the inferred content type.
        const putCall = fetchMock.mock.calls[2]!
        expect(putCall[0]).toBe("https://storage.test/upload/aas_1")
        expect(putCall[1].method).toBe("PUT")
        expect(putCall[1].headers["Content-Type"]).toBe("image/png")

        // The chat message carried the finalized asset as an attachment.
        const sendCall = fetchMock.mock.calls[5]!
        const sendBody = JSON.parse(sendCall[1].body)
        expect(sendBody.query).toContain("sendChatMessage")
        expect(sendBody.variables.input.attachments).toEqual([
            { assetId: "aas_1", name: "mock.png", contentType: "image/png" },
        ])
    })

    it("agent message --file rejects unsupported file types before any upload", async () => {
        const badPath = join(configDir, "tool.exe")
        writeFileSync(badPath, Buffer.from("mz"))

        mockGraphqlResponse({
            environments: {
                nodes: [
                    {
                        id: "env_1",
                        projectId: "prj_1",
                        name: "Sandbox",
                        mode: "SANDBOX",
                        isDefault: true,
                    },
                ],
            },
        })

        const exitCode = await run([
            "agent",
            "message",
            "use this",
            "--project",
            "prj_1",
            "--file",
            badPath,
        ])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("Unsupported attachment type")
        // Only the environments lookup ran; no upload session was created.
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    function accountAgentAssistantMessage(
        overrides: Record<string, unknown> = {},
    ): Record<string, unknown> {
        return {
            id: "amg_2",
            conversationId: "acv_1",
            role: "ASSISTANT",
            status: "STREAMING",
            text: "",
            activity: [],
            proposedActions: [],
            error: null,
            durationMs: null,
            createdTime: "2026-07-31T00:00:00Z",
            ...overrides,
        }
    }

    it("ask sends the question and prints the answer with tool progress on stderr", async () => {
        // resolveAccount → currentUser query
        mockGraphqlResponse(currentUserData)
        // send message
        mockGraphqlResponse({
            sendAccountAgentMessage: {
                conversation: { id: "acv_1", title: "How are my deploys doing?" },
                userMessage: accountAgentAssistantMessage({
                    id: "amg_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "How are my deploys doing?",
                }),
                assistantMessage: accountAgentAssistantMessage(),
            },
        })
        // first poll → assistant COMPLETE with the tool activity trail
        mockGraphqlResponse({
            accountAgentMessages: [
                accountAgentAssistantMessage({
                    status: "COMPLETE",
                    text: "Your last deploy to production succeeded 2 hours ago.",
                    activity: [{ label: "list_deploys (projectId=prj_1)", kind: "tool", elapsedMs: 900 }],
                    durationMs: 4200,
                }),
            ],
        })

        const exitCode = await run(["ask", "How are my deploys doing?"])

        expect(exitCode).toBe(0)
        const sendBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(sendBody.query).toContain("sendAccountAgentMessage")
        expect(sendBody.variables.input.accountId).toBe("acct_1")
        expect(sendBody.variables.input.text).toBe("How are my deploys doing?")
        expect(stdoutLines.join("")).toContain("succeeded 2 hours ago")
        expect(stderrLines.join("")).toContain("list_deploys")
    })

    it("ask --json emits the full message object", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            sendAccountAgentMessage: {
                conversation: { id: "acv_1", title: null },
                userMessage: accountAgentAssistantMessage({
                    id: "amg_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "What projects do I have?",
                }),
                assistantMessage: accountAgentAssistantMessage(),
            },
        })
        mockGraphqlResponse({
            accountAgentMessages: [
                accountAgentAssistantMessage({
                    status: "COMPLETE",
                    text: "You have 2 projects: storefront, blog.",
                    activity: [{ label: "list_projects", kind: "tool", elapsedMs: 300 }],
                }),
            ],
        })

        const exitCode = await run(["--json", "ask", "What projects do I have?"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.conversationId).toBe("acv_1")
        expect(output.message.status).toBe("COMPLETE")
        expect(output.message.activity).toEqual([
            { label: "list_projects", kind: "tool", elapsedMs: 300 },
        ])
    })

    it("ask prints proposed action cards with the confirm command outside a TTY", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            sendAccountAgentMessage: {
                conversation: { id: "acv_1", title: null },
                userMessage: accountAgentAssistantMessage({
                    id: "amg_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "Deploy the storefront",
                }),
                assistantMessage: accountAgentAssistantMessage(),
            },
        })
        mockGraphqlResponse({
            accountAgentMessages: [
                accountAgentAssistantMessage({
                    status: "COMPLETE",
                    text: "I proposed a development deploy — confirm to run it.",
                    proposedActions: [
                        {
                            id: "act_1",
                            kind: "REQUEST_ENVIRONMENT_DEPLOY",
                            consequenceClass: "REVERSIBLE",
                            title: "Deploy storefront to development",
                            summary: "Start a development deploy of storefront.",
                            status: "PROPOSED",
                            costEstimateUsd: null,
                            resultSummary: null,
                            error: null,
                            resolvedAt: null,
                        },
                    ],
                }),
            ],
        })

        const exitCode = await run(["ask", "Deploy the storefront"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("Deploy storefront to development")
        expect(output).toContain("spaceboy confirm amg_2 act_1")
    })

    it("confirm resolves a proposed action and prints the result", async () => {
        mockGraphqlResponse({
            resolveAccountAgentAction: accountAgentAssistantMessage({
                status: "COMPLETE",
                proposedActions: [
                    {
                        id: "act_1",
                        kind: "REQUEST_ENVIRONMENT_DEPLOY",
                        consequenceClass: "REVERSIBLE",
                        title: "Deploy storefront to development",
                        summary: "Start a development deploy of storefront.",
                        status: "EXECUTED",
                        costEstimateUsd: null,
                        resultSummary: "Deploy dpl_9 started; follow it on the Deploys page.",
                        error: null,
                        resolvedAt: "2026-07-31T00:01:00Z",
                    },
                ],
            }),
        })

        const exitCode = await run(["confirm", "amg_2", "act_1"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.query).toContain("resolveAccountAgentAction")
        expect(body.variables.input).toEqual({
            messageId: "amg_2",
            actionId: "act_1",
            approve: true,
        })
        expect(stdoutLines.join("")).toContain("Deploy dpl_9 started")
    })

    // --- workspace chat confirmation cards (the human side of `actions propose`) ---

    function chatAgentAction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            id: "cta_1",
            conversationId: "cnv_1",
            messageId: "msg_2",
            kind: "CREATE_STORE_PRODUCT",
            consequenceClass: "REVERSIBLE",
            title: "Add the Aurora Mug to the store",
            summary: "Creates one Shopify product with the drafted copy.",
            status: "PROPOSED",
            costEstimateUsd: null,
            resultSummary: null,
            error: null,
            resolvedAt: null,
            mintedTaskId: null,
            choices: null,
            createdTime: "2026-07-18T00:00:00Z",
            ...overrides,
        }
    }

    it("agent message renders proposed workspace cards with the confirm command", async () => {
        // resolveEnvironment → environments query
        mockGraphqlResponse({
            environments: {
                nodes: [
                    {
                        id: "env_1",
                        projectId: "prj_1",
                        name: "Sandbox",
                        mode: "SANDBOX",
                        isDefault: true,
                    },
                ],
            },
        })
        // launch session → already READY
        mockGraphqlResponse({
            userDidLaunchVibeSession: {
                id: "vss_1",
                environmentId: "env_1",
                status: "READY",
                bootstrapStage: null,
                estimatedSecondsRemaining: null,
                failureReason: null,
                createdTime: "2026-07-18T00:00:00Z",
            },
        })
        // send message
        mockGraphqlResponse({
            sendChatMessage: {
                conversation: { id: "cnv_1", title: null },
                userMessage: {
                    id: "msg_1",
                    conversationId: "cnv_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "add the mug to the store",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
                assistantMessage: {
                    id: "msg_2",
                    conversationId: "cnv_1",
                    role: "ASSISTANT",
                    status: "STREAMING",
                    text: "",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
            },
        })
        // first poll → assistant COMPLETE
        mockGraphqlResponse({
            chatMessages: [
                {
                    id: "msg_2",
                    conversationId: "cnv_1",
                    role: "ASSISTANT",
                    status: "COMPLETE",
                    text: "I drafted the product — confirm to add it to the store.",
                    error: null,
                    commitSha: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
            ],
        })
        // confirmation-card sweep → one PROPOSED SPEND card
        mockGraphqlResponse({
            chatAgentActions: [
                chatAgentAction({
                    consequenceClass: "SPEND",
                    costEstimateUsd: 12,
                }),
            ],
        })

        const exitCode = await run([
            "agent",
            "message",
            "add the mug to the store",
            "--project",
            "prj_1",
        ])

        expect(exitCode).toBe(0)
        const actionsBody = JSON.parse(fetchMock.mock.calls[4]![1].body)
        expect(actionsBody.query).toContain("chatAgentActions")
        expect(actionsBody.variables.input.conversationId).toBe("cnv_1")
        const output = stdoutLines.join("")
        expect(output).toContain("Add the Aurora Mug to the store")
        // SPEND is visually explicit, and the exact confirm command is shown.
        expect(output).toContain("⚠ SPEND")
        expect(output).toContain("Estimated cost: $12.00")
        expect(output).toContain("To run it: spaceboy confirm cta_1")
    })

    it("agent message suppresses the confirm hint under an agent-session key", async () => {
        // In-pod guard: $REPOBOT_AGENT_SESSION marks the pod's AGENT_SESSION
        // key, whose allow-list denies resolve — the hint would only mislead
        // the in-pod agent into a mutation it cannot run.
        process.env["REPOBOT_AGENT_SESSION"] = "1"
        try {
            mockGraphqlResponse({
                environments: {
                    nodes: [
                        {
                            id: "env_1",
                            projectId: "prj_1",
                            name: "Sandbox",
                            mode: "SANDBOX",
                            isDefault: true,
                        },
                    ],
                },
            })
            mockGraphqlResponse({
                userDidLaunchVibeSession: {
                    id: "vss_1",
                    environmentId: "env_1",
                    status: "READY",
                    bootstrapStage: null,
                    estimatedSecondsRemaining: null,
                    failureReason: null,
                    createdTime: "2026-07-18T00:00:00Z",
                },
            })
            mockGraphqlResponse({
                sendChatMessage: {
                    conversation: { id: "cnv_1", title: null },
                    userMessage: {
                        id: "msg_1",
                        conversationId: "cnv_1",
                        role: "USER",
                        status: "COMPLETE",
                        text: "add the mug to the store",
                        error: null,
                        commitSha: null,
                        createdTime: "2026-07-18T00:00:00Z",
                    },
                    assistantMessage: {
                        id: "msg_2",
                        conversationId: "cnv_1",
                        role: "ASSISTANT",
                        status: "STREAMING",
                        text: "",
                        error: null,
                        commitSha: null,
                        createdTime: "2026-07-18T00:00:00Z",
                    },
                },
            })
            mockGraphqlResponse({
                chatMessages: [
                    {
                        id: "msg_2",
                        conversationId: "cnv_1",
                        role: "ASSISTANT",
                        status: "COMPLETE",
                        text: "I drafted the product — confirm to add it to the store.",
                        error: null,
                        commitSha: null,
                        createdTime: "2026-07-18T00:00:00Z",
                    },
                ],
            })
            mockGraphqlResponse({ chatAgentActions: [chatAgentAction()] })

            const exitCode = await run([
                "agent",
                "message",
                "add the mug to the store",
                "--project",
                "prj_1",
            ])

            expect(exitCode).toBe(0)
            const output = stdoutLines.join("")
            expect(output).toContain("Add the Aurora Mug to the store")
            expect(output).not.toContain("spaceboy confirm")
            expect(output).toContain("A confirmation card was shown to the user")
        } finally {
            delete process.env["REPOBOT_AGENT_SESSION"]
        }
    })

    it("confirm <actionId> approves a workspace chat action and prints the result", async () => {
        mockGraphqlResponse({
            resolveChatAgentAction: chatAgentAction({
                status: "EXECUTED",
                resultSummary: "Product prd_9 created in the store.",
                resolvedAt: "2026-07-18T00:01:00Z",
            }),
        })

        const exitCode = await run(["confirm", "cta_1", "--choice", "publish_now"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.query).toContain("resolveChatAgentAction")
        expect(body.variables.input).toEqual({
            actionId: "cta_1",
            approve: true,
            choiceId: "publish_now",
        })
        expect(stdoutLines.join("")).toContain("Product prd_9 created in the store.")
    })

    it("confirm <actionId> --deny declines the workspace chat action", async () => {
        mockGraphqlResponse({
            resolveChatAgentAction: chatAgentAction({
                status: "DENIED",
                resolvedAt: "2026-07-18T00:01:00Z",
            }),
        })

        const exitCode = await run(["confirm", "cta_1", "--deny"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.variables.input).toEqual({ actionId: "cta_1", approve: false })
        expect(stdoutLines.join("")).toContain("Canceled — nothing was run.")
    })

    it("ask exits nonzero when the agent run fails", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            sendAccountAgentMessage: {
                conversation: { id: "acv_1", title: null },
                userMessage: accountAgentAssistantMessage({
                    id: "amg_1",
                    role: "USER",
                    status: "COMPLETE",
                    text: "Am I over budget?",
                }),
                assistantMessage: accountAgentAssistantMessage(),
            },
        })
        mockGraphqlResponse({
            accountAgentMessages: [
                accountAgentAssistantMessage({
                    status: "FAILED",
                    error: "The account agent's monthly budget of $10.00 has been used up for this calendar month.",
                }),
            ],
        })

        const exitCode = await run(["ask", "Am I over budget?"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("monthly budget")
    })

    function setupDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            id: "psd_1",
            status: "DRAFT",
            name: null,
            templateKey: null,
            model: null,
            planSummary: null,
            estimatedCostMicros: null,
            projectId: null,
            migrationId: null,
            failureReason: null,
            stepDataJson: "{}",
            createdTime: "2026-07-25T00:00:00Z",
            finishedAt: null,
            briefStatus: [],
            checkpoints: [],
            agentNarration: null,
            liveDeploy: null,
            ...overrides,
        }
    }

    it("setup start runs vision -> estimate -> plan -> start against the wizard pipeline", async () => {
        mockGraphqlResponse({ upsertProjectSetupDraft: setupDraft() })
        mockGraphqlResponse({
            generateProjectVision: setupDraft({ name: "Dog Park" }),
        })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            projectSetupEstimate: {
                breakdown: [{ label: "Pages", units: 4 }],
                modelEstimates: [],
                estimatedCostMicros: 9_000_000,
                estimatedMinutes: 14,
                recommendedModel: "composer-2.5",
            },
        })
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 20,
                planCreditBalanceUsd: 5,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
            },
        })
        mockGraphqlResponse({
            prepareProjectSetupPlan: setupDraft({
                name: "Dog Park",
                status: "PLAN_READY",
                planSummary: "## The plan",
                estimatedCostMicros: 9_000_000,
            }),
        })
        mockGraphqlResponse({
            startProjectSetup: setupDraft({ name: "Dog Park", status: "QUEUED" }),
        })

        const exitCode = await run([
            "--json",
            "setup",
            "start",
            "A dog park site with memberships and events",
            "--yes",
            "--no-wait",
        ])

        expect(exitCode).toBe(0)
        expect(fetchMock).toHaveBeenCalledTimes(7)
        const visionBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(visionBody.query).toContain("generateProjectVision")
        expect(visionBody.variables.input.description).toContain("dog park")
        const startBody = JSON.parse(fetchMock.mock.calls[6]![1].body)
        expect(startBody.query).toContain("startProjectSetup")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toEqual({ draftId: "psd_1", status: "QUEUED" })
    })

    it("setup start fails before plan work when credits do not cover the estimate", async () => {
        mockGraphqlResponse({ upsertProjectSetupDraft: setupDraft() })
        mockGraphqlResponse({
            generateProjectVision: setupDraft({ name: "Dog Park" }),
        })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            projectSetupEstimate: {
                breakdown: [],
                modelEstimates: [],
                estimatedCostMicros: 9_000_000,
                estimatedMinutes: 14,
                recommendedModel: "composer-2.5",
            },
        })
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 1.5,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
            },
        })
        mockGraphqlResponse({
            createUsageTopUpCheckoutSession: { url: "https://checkout.stripe.test/cs_123" },
        })

        const exitCode = await run([
            "setup",
            "start",
            "A dog park site with memberships and events",
            "--yes",
            "--no-wait",
        ])

        expect(exitCode).toBe(1)
        const stderr = stderrLines.join("")
        expect(stderr).toContain("Not enough usage credits")
        // The shortfall ($7.50) is below the $10 minimum, so the minted
        // checkout link covers the minimum top-up instead.
        expect(stderr).toContain("Add $10 of credits")
        expect(stderr).toContain("https://checkout.stripe.test/cs_123")
        const topUpBody = JSON.parse(fetchMock.mock.calls[5]![1].body)
        expect(topUpBody.query).toContain("createUsageTopUpCheckoutSession")
        expect(topUpBody.variables.input).toEqual({ accountId: "acct_1", amountUsd: 10 })
        // preparePlan and start never ran.
        expect(fetchMock).toHaveBeenCalledTimes(6)
    })

    it("setup start requires --yes in non-interactive shells", async () => {
        mockGraphqlResponse({ upsertProjectSetupDraft: setupDraft() })
        mockGraphqlResponse({
            generateProjectVision: setupDraft({ name: "Dog Park" }),
        })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            projectSetupEstimate: {
                breakdown: [],
                modelEstimates: [],
                estimatedCostMicros: 1_000_000,
                estimatedMinutes: 10,
                recommendedModel: "composer-2.5",
            },
        })
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 20,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
            },
        })
        mockGraphqlResponse({
            prepareProjectSetupPlan: setupDraft({ status: "PLAN_READY", planSummary: "plan" }),
        })

        const exitCode = await run([
            "setup",
            "start",
            "A dog park site with memberships and events",
        ])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("--yes")
    })

    it("setup start rejects non-image inspiration before any network call", async () => {
        const badPath = join(configDir, "notes.pdf")
        writeFileSync(badPath, Buffer.from("%PDF"))

        const exitCode = await run([
            "setup",
            "start",
            "A dog park site with memberships and events",
            "--file",
            badPath,
            "--yes",
        ])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("Inspiration must be an image")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("setup status --json prints the draft with its live URL", async () => {
        mockGraphqlResponse({
            projectSetupDraftById: setupDraft({
                name: "Dog Park",
                status: "COMPLETED",
                projectId: "prj_9",
                liveDeploy: {
                    deployId: "dep_1",
                    status: "SUCCEEDED",
                    resultUrl: "https://dog-park.sites.spaceboy.ai",
                },
            }),
        })
        mockGraphqlResponse({ projectSetupEvents: [] })

        const exitCode = await run(["--json", "setup", "status", "--draft", "psd_1"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.status).toBe("COMPLETED")
        expect(output.liveDeploy.resultUrl).toBe("https://dog-park.sites.spaceboy.ai")
        // The wizard steps arrive as a real object, not double-encoded JSON.
        expect(output.stepData).toEqual({})
        expect(output.stepDataJson).toBeUndefined()
    })

    it("setup status anchors the duration on the newest retry, not the first attempt", async () => {
        mockGraphqlResponse({
            projectSetupDraftById: setupDraft({
                name: "Dog Park",
                status: "COMPLETED",
                projectId: "prj_9",
                finishedAt: "2026-07-25T00:20:00Z",
            }),
        })
        mockGraphqlResponse({
            projectSetupEvents: [
                {
                    id: "evt_1",
                    kind: "SETUP_REQUESTED",
                    message: "requested",
                    createdTime: "2026-07-25T00:00:00Z",
                },
                {
                    id: "evt_2",
                    kind: "SETUP_FAILED",
                    message: "failed",
                    createdTime: "2026-07-25T00:05:00Z",
                },
                {
                    id: "evt_3",
                    kind: "SETUP_REQUESTED",
                    message: "retried",
                    createdTime: "2026-07-25T00:15:00Z",
                },
            ],
        })

        const exitCode = await run(["setup", "status", "--draft", "psd_1"])

        expect(exitCode).toBe(0)
        // 00:15 -> 00:20 is the retried run; the failed 15 minutes before it
        // do not accumulate.
        expect(stdoutLines.join("")).toContain("5m 0s")
    })

    it("setup checkpoints shows the roadmap and the review call to action", async () => {
        mockGraphqlResponse({
            projectSetupDraftById: setupDraft({
                name: "Dog Park",
                status: "COMPLETED",
                projectId: "prj_9",
                checkpoints: [
                    {
                        id: "checkpoint-landing",
                        kind: "landing",
                        title: "Landing page",
                        status: "awaiting_review",
                        handoffNote: "The hero and pricing sections are live.",
                    },
                    {
                        id: "checkpoint-app",
                        kind: "app",
                        title: "Member dashboard",
                        status: "pending",
                        handoffNote: null,
                    },
                ],
            }),
        })

        const exitCode = await run(["setup", "checkpoints", "--draft", "psd_1"])

        expect(exitCode).toBe(0)
        const stdout = stdoutLines.join("\n")
        expect(stdout).toContain("Landing page")
        expect(stdout).toContain("awaiting_review")
        expect(stdout).toContain("Member dashboard")
        expect(stderrLines.join("\n")).toContain("spaceboy setup next")
    })

    it("setup next accepts the reviewed checkpoint and starts the next one", async () => {
        mockGraphqlResponse({
            startNextProjectCheckpoint: setupDraft({
                name: "Dog Park",
                status: "COMPLETED",
                projectId: "prj_9",
                checkpoints: [
                    {
                        id: "checkpoint-landing",
                        kind: "landing",
                        title: "Landing page",
                        status: "accepted",
                        handoffNote: null,
                    },
                    {
                        id: "checkpoint-app",
                        kind: "app",
                        title: "Member dashboard",
                        status: "building",
                        handoffNote: null,
                    },
                ],
            }),
        })

        const exitCode = await run(["setup", "next", "--project", "prj_9"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.variables.input.projectId).toBe("prj_9")
        expect(stderrLines.join("\n")).toContain("Member dashboard")
    })

    /** Queues the three fetches one uploadAttachment makes. */
    function mockAssetUpload(assetId: string, name: string): void {
        mockGraphqlResponse({
            createAccountAssetUpload: {
                asset: { id: assetId, name, contentType: "image/png" },
                uploadUrl: `https://storage.test/upload/${assetId}`,
            },
        })
        fetchMock.mockResolvedValueOnce({ ok: true, status: 200 })
        mockGraphqlResponse({
            finalizeAccountAsset: { id: assetId, name, contentType: "image/png", status: "READY" },
        })
    }

    it("setup start --design binds comps to pages and arms strict review", async () => {
        const homeComp = join(configDir, "home.png")
        const pricingComp = join(configDir, "pricing.png")
        writeFileSync(homeComp, Buffer.from([0x89, 0x50]))
        writeFileSync(pricingComp, Buffer.from([0x89, 0x50]))

        mockAssetUpload("aas_home", "home.png")
        mockAssetUpload("aas_pricing", "pricing.png")
        mockGraphqlResponse({ upsertProjectSetupDraft: setupDraft() })
        // The vision pass derives the pages and seeds its own generated comp
        // for home — the user's upload must win the binding, not replace it.
        mockGraphqlResponse({
            generateProjectVision: setupDraft({
                name: "Dog Park",
                stepDataJson: JSON.stringify({
                    marketingPages: {
                        preset: "soft-saas",
                        pages: [
                            { id: "home", path: "/", title: "Home", blueprint: "landing" },
                            { id: "pricing", path: "/pricing", title: "Pricing", blueprint: "pricing" },
                        ],
                    },
                    assets: {
                        assets: [
                            {
                                assetId: "aas_generated",
                                filename: "home-comp.png",
                                purpose: "Pipeline comp",
                                role: "page-design",
                                targetPageId: "home",
                                generated: true,
                            },
                        ],
                    },
                }),
            }),
        })
        mockGraphqlResponse({ saveProjectSetupStep: setupDraft({ name: "Dog Park" }) })
        mockGraphqlResponse({ saveProjectSetupStep: setupDraft({ name: "Dog Park" }) })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            projectSetupEstimate: {
                breakdown: [],
                modelEstimates: [],
                estimatedCostMicros: 9_000_000,
                estimatedMinutes: 14,
                recommendedModel: "composer-2.5",
            },
        })
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 20,
                planCreditBalanceUsd: 5,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
            },
        })
        mockGraphqlResponse({
            prepareProjectSetupPlan: setupDraft({ status: "PLAN_READY", planSummary: "plan" }),
        })
        mockGraphqlResponse({
            startProjectSetup: setupDraft({ name: "Dog Park", status: "QUEUED" }),
        })

        const exitCode = await run([
            "setup",
            "start",
            "A dog park site with memberships and events",
            "--design",
            homeComp,
            "--design",
            `${pricingComp}:pricing`,
            "--strict-design",
            "--yes",
            "--no-wait",
        ])

        expect(exitCode).toBe(0)
        // Uploads (3 calls each) come first; call 8 is the assets merge.
        const assetsBody = JSON.parse(fetchMock.mock.calls[8]![1].body)
        expect(assetsBody.query).toContain("saveProjectSetupStep")
        expect(assetsBody.variables.input.stepKey).toBe("assets")
        const savedAssets = JSON.parse(assetsBody.variables.input.dataJson).assets
        // The generated comp stays; the two user comps append without a
        // generated flag (that's what makes them win the binding).
        expect(savedAssets).toHaveLength(3)
        expect(savedAssets[0].assetId).toBe("aas_generated")
        expect(savedAssets[1]).toEqual({
            assetId: "aas_home",
            filename: "home.png",
            purpose: "Design target for Home",
            role: "page-design",
            targetPageId: "home",
        })
        expect(savedAssets[2].targetPageId).toBe("pricing")
        // Strict review saves right after the design targets.
        const strictBody = JSON.parse(fetchMock.mock.calls[9]![1].body)
        expect(strictBody.variables.input.stepKey).toBe("designReview")
        expect(JSON.parse(strictBody.variables.input.dataJson)).toEqual({ strict: true })
    })

    it("setup start --design rejects a page id the vision did not derive", async () => {
        const comp = join(configDir, "comp.png")
        writeFileSync(comp, Buffer.from([0x89, 0x50]))

        mockAssetUpload("aas_comp", "comp.png")
        mockGraphqlResponse({ upsertProjectSetupDraft: setupDraft() })
        mockGraphqlResponse({
            generateProjectVision: setupDraft({
                name: "Dog Park",
                stepDataJson: JSON.stringify({
                    marketingPages: {
                        preset: "soft-saas",
                        pages: [{ id: "home", path: "/", title: "Home", blueprint: "landing" }],
                    },
                }),
            }),
        })

        const exitCode = await run([
            "setup",
            "start",
            "A dog park site with memberships and events",
            "--design",
            `${comp}:checkout`,
            "--yes",
            "--no-wait",
        ])

        expect(exitCode).toBe(2)
        const stderr = stderrLines.join("")
        expect(stderr).toContain('"checkout" is not in the derived plan')
        expect(stderr).toContain("home")
        expect(stderr).toContain("login")
    })

    it("setup start --strict-design requires at least one --design", async () => {
        const exitCode = await run([
            "setup",
            "start",
            "A dog park site with memberships and events",
            "--strict-design",
        ])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("--strict-design needs at least one --design")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("setup step set saves any wizard step and step show reads it back", async () => {
        mockGraphqlResponse({
            saveProjectSetupStep: setupDraft({
                stepDataJson: JSON.stringify({ capabilities: { capabilities: ["AUTH"] } }),
            }),
        })

        const exitCode = await run([
            "setup",
            "step",
            "set",
            "capabilities",
            "--data",
            '{"capabilities":["AUTH"]}',
            "--draft",
            "psd_1",
        ])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.variables.input).toEqual({
            draftId: "psd_1",
            stepKey: "capabilities",
            dataJson: '{"capabilities":["AUTH"]}',
            completed: true,
        })
        expect(stderrLines.join("")).toContain('Saved the "capabilities" step')

        // step show prints the stored payload.
        stdoutLines.length = 0
        mockGraphqlResponse({
            projectSetupDraftById: setupDraft({
                stepDataJson: JSON.stringify({ capabilities: { capabilities: ["AUTH"] } }),
            }),
        })
        const showExit = await run(["setup", "step", "show", "capabilities", "--draft", "psd_1"])
        expect(showExit).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toEqual({ capabilities: ["AUTH"] })
    })

    it("setup step set rejects non-object payloads before any network call", async () => {
        const badJson = await run(["setup", "step", "set", "styling", "--data", "not json"])
        expect(badJson).toBe(2)
        const notObject = await run(["setup", "step", "set", "styling", "--data", "[1,2]"])
        expect(notObject).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("setup migrate starts the migration pipeline and follows it to review", async () => {
        mockGraphqlResponse({ upsertProjectSetupDraft: setupDraft({ name: "storefront" }) })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            projectSetupEstimate: {
                breakdown: [],
                modelEstimates: [],
                estimatedCostMicros: 9_000_000,
                estimatedMinutes: 45,
                recommendedModel: "claude-fable-5",
            },
        })
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 20,
                planCreditBalanceUsd: 5,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
            },
        })
        mockGraphqlResponse({
            startProjectSetup: setupDraft({
                name: "storefront",
                status: "COMPLETED",
                projectId: "prj_7",
                migrationId: "mig_1",
            }),
        })
        // followMigration's first poll already finds it parked for review.
        mockGraphqlResponse({
            repoMigrationById: {
                id: "mig_1",
                projectId: "prj_7",
                status: "AWAITING_REVIEW",
                sourceOwner: "acme",
                sourceName: "storefront",
                sourceRef: null,
                platform: "FULL_STACK",
                templateKey: null,
                model: "claude-fable-5",
                prUrl: "https://github.test/acme/storefront/pull/1",
                failureReason: null,
                createdTime: "2026-07-25T00:00:00Z",
                finishedAt: null,
            },
        })
        mockGraphqlResponse({
            repoMigrationEvents: [
                {
                    id: "mev_1",
                    kind: "PR_OPENED",
                    message: "Migration PR opened",
                    createdTime: "2026-07-25T00:05:00Z",
                },
            ],
        })

        const exitCode = await run(["setup", "migrate", "acme/storefront", "--yes"])

        expect(exitCode).toBe(0)
        const upsertBody = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(upsertBody.variables.input.fields).toEqual({
            source: "MIGRATE",
            name: "storefront",
            repositoryOwner: "acme",
            repositoryName: "storefront",
        })
        const output = stdoutLines.join("\n") + stderrLines.join("\n")
        expect(output).toContain("ready for your review")
        expect(output).toContain("https://github.test/acme/storefront/pull/1")
        expect(output).toContain("[PR_OPENED] Migration PR opened")
    })

    it("setup migrate requires an owner/repo argument", async () => {
        const exitCode = await run(["setup", "migrate", "just-a-name", "--yes"])
        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("owner/repo")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("setup models and setup templates list the catalogs", async () => {
        mockGraphqlResponse({
            projectSetupModels: [
                {
                    model: "composer-2.5",
                    name: "Composer 2.5",
                    vendor: "Cursor",
                    tagline: "Fast and cheap",
                    recommended: true,
                },
                {
                    model: "claude-fable-5",
                    name: "Fable 5",
                    vendor: "Anthropic",
                    tagline: "The flagship",
                    recommended: false,
                },
            ],
        })
        const modelsExit = await run(["setup", "models"])
        expect(modelsExit).toBe(0)
        const modelsOutput = stdoutLines.join("\n")
        expect(modelsOutput).toContain("composer-2.5 *")
        expect(modelsOutput).toContain("claude-fable-5")

        stdoutLines.length = 0
        mockGraphqlResponse({
            projectTemplates: [
                {
                    key: "repobot-saas",
                    name: "Shop",
                    description: "A storefront starter",
                    platform: "FULL_STACK",
                    capabilities: ["AUTH", "PAYMENTS"],
                    intent: "store",
                },
            ],
        })
        const templatesExit = await run(["setup", "templates"])
        expect(templatesExit).toBe(0)
        const templatesOutput = stdoutLines.join("\n")
        expect(templatesOutput).toContain("repobot-saas")
        expect(templatesOutput).toContain("AUTH, PAYMENTS")
    })

    it("setup status --wait closes with the checkpoint truth when more checkpoints remain", async () => {
        const completedDraft = setupDraft({
            name: "Dog Park",
            status: "COMPLETED",
            projectId: "prj_9",
            finishedAt: "2026-07-25T00:10:00Z",
            liveDeploy: { status: "SUCCEEDED", resultUrl: "https://dev.example.test" },
            checkpoints: [
                {
                    id: "checkpoint-landing",
                    kind: "landing",
                    title: "Landing page",
                    status: "awaiting_review",
                    handoffNote: "Landing page is up.",
                },
                {
                    id: "checkpoint-pricing",
                    kind: "page",
                    title: "Pricing page",
                    status: "pending",
                    handoffNote: null,
                },
            ],
        })
        const events = [
            {
                id: "evt_1",
                kind: "SETUP_REQUESTED",
                message: "Build requested",
                metadata: null,
                createdTime: "2026-07-25T00:00:00Z",
            },
        ]
        // followSetup's poll: draft + events; then the closing re-read of events.
        mockGraphqlResponse({ projectSetupDraftById: completedDraft })
        mockGraphqlResponse({ projectSetupEvents: events })
        mockGraphqlResponse({ projectSetupEvents: events })

        const exitCode = await run(["setup", "status", "--draft", "psd_1", "--wait"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("\n") + stderrLines.join("\n")
        // Without --advance the follow parks at the review gate instead of
        // starting billed runs on an observation command.
        expect(output).toContain('"Landing page" of "Dog Park" is ready for review')
        expect(output).toContain("1 more planned")
        expect(output).toContain("spaceboy setup next")
        // The live URL still closes the loop.
        expect(output).toContain("https://dev.example.test")
    })

    it("setup status --wait --advance accepts review gates and follows the roadmap to done", async () => {
        vi.useFakeTimers()
        try {
            const landing = {
                id: "checkpoint-landing",
                kind: "landing",
                title: "Landing page",
                handoffNote: null,
            }
            const dashboard = {
                id: "checkpoint-app",
                kind: "app",
                title: "Member dashboard",
                handoffNote: null,
            }
            const events = [
                {
                    id: "evt_1",
                    kind: "SETUP_REQUESTED",
                    message: "Build requested",
                    metadata: null,
                    createdTime: "2026-07-25T00:00:00Z",
                },
            ]
            const baseDraft = {
                name: "Dog Park",
                status: "COMPLETED",
                projectId: "prj_9",
                estimatedCostMicros: 9_000_000,
                finishedAt: "2026-07-25T00:10:00Z",
                liveDeploy: { status: "SUCCEEDED", resultUrl: "https://dev.example.test" },
            }
            // followSetup's first poll: checkpoint 1 under review, checkpoint
            // 2 pending, nothing building — a stopped chain with a review up.
            mockGraphqlResponse({
                projectSetupDraftById: setupDraft({
                    ...baseDraft,
                    checkpoints: [
                        { ...landing, status: "awaiting_review" },
                        { ...dashboard, status: "pending" },
                    ],
                }),
            })
            mockGraphqlResponse({ projectSetupEvents: events })
            // --advance: the non-gating "looks good" accepts the review...
            mockGraphqlResponse({
                acceptReviewedCheckpoints: setupDraft({
                    ...baseDraft,
                    checkpoints: [
                        { ...landing, status: "accepted" },
                        { ...dashboard, status: "pending" },
                    ],
                }),
            })
            // ...and the stopped chain is resumed separately.
            mockGraphqlResponse({
                startNextProjectCheckpoint: setupDraft({
                    ...baseDraft,
                    checkpoints: [
                        { ...landing, status: "accepted" },
                        { ...dashboard, status: "building" },
                    ],
                }),
            })
            // The roadmap poll after one interval: the last checkpoint built
            // and now sits in review. Done means *reviewed*, not merely
            // built — the follower must accept this final review too.
            mockGraphqlResponse({
                projectSetupDraftById: setupDraft({
                    ...baseDraft,
                    checkpoints: [
                        { ...landing, status: "accepted" },
                        { ...dashboard, status: "awaiting_review" },
                    ],
                }),
            })
            mockGraphqlResponse({ projectSetupEvents: events })
            mockGraphqlResponse({
                acceptReviewedCheckpoints: setupDraft({
                    ...baseDraft,
                    checkpoints: [
                        { ...landing, status: "accepted" },
                        { ...dashboard, status: "accepted" },
                    ],
                }),
            })
            // The closing events re-read, then the actual-cost lookup.
            mockGraphqlResponse({ projectSetupEvents: events })
            mockGraphqlResponse(currentUserData)
            mockGraphqlResponse({
                agentRuns: {
                    nodes: [
                        {
                            costMicros: 1_800_000,
                            tokenUsage: {
                                inputTokens: 900_000,
                                outputTokens: 100_000,
                                cacheReadTokens: 0,
                                cacheWriteTokens: 0,
                            },
                        },
                        {
                            costMicros: 700_000,
                            tokenUsage: {
                                inputTokens: 500_000,
                                outputTokens: 0,
                                cacheReadTokens: 500_000,
                                cacheWriteTokens: 0,
                            },
                        },
                    ],
                },
            })

            const resultPromise = run([
                "setup",
                "status",
                "--draft",
                "psd_1",
                "--wait",
                "--advance",
            ])
            await vi.advanceTimersByTimeAsync(5_000)
            const exitCode = await resultPromise

            expect(exitCode).toBe(0)
            const output = stdoutLines.join("\n") + stderrLines.join("\n")
            expect(output).toContain('Accepted "Landing page"')
            expect(output).toContain(
                "Resumed the checkpoint chain — building: Member dashboard (billed as a normal agent run)",
            )
            expect(output).toContain('Accepted "Member dashboard"')
            expect(output).toContain('"Dog Park" is built')
            expect(output).toContain("all 2 checkpoints")
            expect(output).toContain(
                "Agent cost: $2.50 across 2 runs, 2.0M tokens (plan estimate was $9.00)",
            )
            expect(output).toContain("Live at: https://dev.example.test")
            const acceptBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
            expect(acceptBody.query).toContain("acceptReviewedCheckpoints")
            expect(acceptBody.variables.input.projectId).toBe("prj_9")
            const resumeBody = JSON.parse(fetchMock.mock.calls[3]![1].body)
            expect(resumeBody.query).toContain("startNextProjectCheckpoint")
        } finally {
            vi.useRealTimers()
        }
    })

    it("runs doctor diagnoses failures, retry loops, and long gaps from the recorded signal", async () => {
        const shellStep = (elapsedMs: number) => ({
            label: "Running commands…",
            kind: "shell",
            filePaths: null,
            elapsedMs,
            detail: "npm install --no-audit",
            durationMs: 30_000,
        })
        mockGraphqlResponse({
            agentRunById: {
                id: "arn_1",
                accountId: "acct_1",
                projectId: "prj_9",
                environmentId: null,
                kind: "SETUP",
                status: "FAILED",
                setupDraftId: "psd_1",
                conversationId: null,
                chatMessageId: null,
                model: "composer-2.5",
                startedAt: "2026-07-25T00:00:00Z",
                finishedAt: "2026-07-25T00:20:00Z",
                durationMs: 1_200_000,
                lastHeartbeatAt: "2026-07-25T00:19:00Z",
                currentLabel: null,
                failureReason: "npm install exhausted its retries",
                interrupted: true,
                costMicros: 900_000,
                tokenUsage: null,
                timeBreakdown: {
                    readingMs: 10_000,
                    editingMs: 5_000,
                    searchingMs: 5_000,
                    commandsMs: 700_000,
                    imageMs: 0,
                    otherMs: 0,
                },
                phaseStats: null,
                steps: [
                    shellStep(10_000),
                    shellStep(70_000),
                    shellStep(130_000),
                    // A 5-minute silent stretch after the last retry.
                    {
                        label: "Reading files…",
                        kind: "read",
                        filePaths: null,
                        elapsedMs: 430_000,
                        detail: null,
                        durationMs: null,
                    },
                ],
            },
        })

        const exitCode = await run(["--json", "runs", "doctor", "arn_1"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        const codes = output.findings.map((finding: { code: string }) => finding.code)
        expect(codes).toContain("run-failed")
        expect(codes).toContain("pod-replaced")
        expect(codes).toContain("repeated-command")
        expect(codes).toContain("long-gap")
        expect(codes).toContain("command-heavy")
        const retry = output.findings.find(
            (finding: { code: string }) => finding.code === "repeated-command",
        )
        expect(retry.message).toContain("npm install --no-audit")
        expect(retry.message).toContain("3 times")
    })

    it("runs transcript pages through every event and prints raw NDJSON with --json", async () => {
        const eventLine = (seq: number, text: string) =>
            JSON.stringify({
                runId: "run-sdk-1",
                seq,
                eventType: "assistant",
                payload: { text },
            })
        mockGraphqlResponse({
            agentRunTranscript: {
                runId: "arn_1",
                cursorRunId: "run-sdk-1",
                totalEvents: 3,
                events: [eventLine(0, "reading the repo"), eventLine(1, "editing App.tsx")],
            },
        })
        mockGraphqlResponse({
            agentRunTranscript: {
                runId: "arn_1",
                cursorRunId: "run-sdk-1",
                totalEvents: 3,
                events: [eventLine(2, "done")],
            },
        })

        const exitCode = await run(["--json", "runs", "transcript", "arn_1"])

        expect(exitCode).toBe(0)
        const lines = stdoutLines
            .join("")
            .split("\n")
            .filter((line) => line.length > 0)
        expect(lines).toHaveLength(3)
        expect(JSON.parse(lines[2]!)).toMatchObject({ seq: 2, eventType: "assistant" })
        // The second request resumed after the first page's last seq.
        const secondBody = JSON.parse(fetchMock.mock.calls[1]![1].body as string) as {
            variables: { input: { afterSeq: number } }
        }
        expect(secondBody.variables.input.afterSeq).toBe(1)
    })

    it("runs transcript renders readable event lines without --json", async () => {
        mockGraphqlResponse({
            agentRunTranscript: {
                runId: "arn_1",
                cursorRunId: "run-sdk-1",
                totalEvents: 2,
                events: [
                    JSON.stringify({
                        runId: "run-sdk-1",
                        seq: 0,
                        eventType: "tool_call",
                        payload: { name: "shell", command: "npm run build" },
                    }),
                    JSON.stringify({
                        runId: "run-sdk-1",
                        seq: 1,
                        eventType: "assistant",
                        payload: { text: "The build passes." },
                    }),
                ],
            },
        })

        const exitCode = await run(["runs", "transcript", "arn_1"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("tool_call")
        expect(output).toContain("npm run build")
        expect(output).toContain("The build passes.")
        expect(stderrLines.join("")).toContain("2 of 2 events")
    })

    it("setup events --json prints the pipeline events with parsed metadata", async () => {
        mockGraphqlResponse({
            projectSetupEvents: [
                {
                    id: "evt_1",
                    kind: "SETUP_REQUESTED",
                    message: "Build requested",
                    metadata: null,
                    createdTime: "2026-07-25T00:00:00Z",
                },
                {
                    id: "evt_2",
                    kind: "SITE_PUBLISHING",
                    message: "Publishing",
                    metadata: JSON.stringify({ environmentDeployId: "dep_1" }),
                    createdTime: "2026-07-25T00:05:00Z",
                },
            ],
        })

        const exitCode = await run(["--json", "setup", "events", "--draft", "psd_1"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toHaveLength(2)
        // Metadata arrives parsed, not as a string an agent must re-parse.
        expect(output[1].metadata).toEqual({ environmentDeployId: "dep_1" })
    })

    it("setup next --wait follows the checkpoint until it is ready to review", async () => {
        const checkpoints = (dashboardStatus: string) => [
            {
                id: "checkpoint-landing",
                kind: "landing",
                title: "Landing page",
                status: "accepted",
                handoffNote: null,
            },
            {
                id: "checkpoint-app",
                kind: "app",
                title: "Member dashboard",
                status: dashboardStatus,
                handoffNote: dashboardStatus === "awaiting_review" ? "Dashboard is live." : null,
            },
        ]
        mockGraphqlResponse({
            startNextProjectCheckpoint: setupDraft({
                name: "Dog Park",
                status: "COMPLETED",
                projectId: "prj_9",
                checkpoints: checkpoints("building"),
            }),
        })
        // The first followCheckpoint poll already sees it settle.
        mockGraphqlResponse({
            projectSetupDraftById: setupDraft({
                name: "Dog Park",
                status: "COMPLETED",
                projectId: "prj_9",
                checkpoints: checkpoints("awaiting_review"),
            }),
        })
        mockGraphqlResponse({ projectSetupEvents: [] })

        const exitCode = await run(["setup", "next", "--project", "prj_9", "--wait"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("\n") + stderrLines.join("\n")
        expect(output).toContain('"Member dashboard" is ready to review')
        expect(output).toContain("Dashboard is live.")
        expect(output).toContain("last planned checkpoint")
    })

    it("setup next --wait fails cleanly when the checkpoint outlives the timeout", async () => {
        const buildingDraft = setupDraft({
            name: "Dog Park",
            status: "COMPLETED",
            projectId: "prj_9",
            checkpoints: [
                {
                    id: "checkpoint-app",
                    kind: "app",
                    title: "Member dashboard",
                    status: "building",
                    handoffNote: null,
                },
            ],
        })
        mockGraphqlResponse({ startNextProjectCheckpoint: buildingDraft })
        mockGraphqlResponse({ projectSetupDraftById: buildingDraft })
        mockGraphqlResponse({ projectSetupEvents: [] })

        const exitCode = await run([
            "setup",
            "next",
            "--project",
            "prj_9",
            "--wait",
            "--timeout",
            "0",
        ])

        expect(exitCode).toBe(1)
        const stderr = stderrLines.join("\n")
        expect(stderr).toContain("did not finish within 0 minutes")
        expect(stderr).toContain("spaceboy setup checkpoints")
    })

    it("setup start --template-only requires the template and name upfront", async () => {
        const exitCode = await run(["setup", "start", "--template-only"])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("--template <key> and --name <name>")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("setup start --template-only starts free with no vision or plan calls", async () => {
        mockGraphqlResponse({
            upsertProjectSetupDraft: setupDraft({ name: "Dog Park", templateKey: "repobot-saas" }),
        })
        mockGraphqlResponse({
            startProjectSetup: setupDraft({
                name: "Dog Park",
                templateKey: "repobot-saas",
                status: "QUEUED",
            }),
        })

        const exitCode = await run([
            "setup",
            "start",
            "--template-only",
            "--template",
            "repobot-saas",
            "--name",
            "Dog Park",
            "--no-wait",
        ])

        expect(exitCode).toBe(0)
        // Exactly two calls: upsert + start. No vision, estimate, or plan.
        expect(fetchMock).toHaveBeenCalledTimes(2)
        const startBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(startBody.variables.input.templateOnly).toBe(true)
    })

    it("setup cancel stops the run and keeps the project retryable", async () => {
        mockGraphqlResponse({
            cancelProjectSetup: setupDraft({
                name: "Dog Park",
                status: "FAILED",
                failureReason: "Setup was canceled before it finished.",
            }),
        })

        const exitCode = await run(["setup", "cancel", "--draft", "psd_1"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.query).toContain("cancelProjectSetup")
        expect(body.variables.input.draftId).toBe("psd_1")
        const output = stdoutLines.join("") + stderrLines.join("")
        expect(output).toContain("Setup canceled")
        expect(output).toContain("setup retry --draft psd_1")
    })

    it("setup start recovers the vision from the draft marker when the connection drops", async () => {
        vi.useFakeTimers()
        try {
            mockGraphqlResponse({ upsertProjectSetupDraft: setupDraft() })
            // The generation request dies in transit; the server keeps
            // working and stamps the outcome onto the draft.
            fetchMock.mockRejectedValueOnce(new Error("socket hang up"))
            mockGraphqlResponse({
                projectSetupDraftById: setupDraft({
                    stepDataJson: JSON.stringify({
                        visionGeneration: {
                            state: "RUNNING",
                            startedAt: "2026-07-25T00:00:00Z",
                        },
                    }),
                }),
            })
            mockGraphqlResponse({
                projectSetupDraftById: setupDraft({
                    name: "Dog Park",
                    stepDataJson: JSON.stringify({
                        visionGeneration: {
                            state: "READY",
                            startedAt: "2026-07-25T00:00:00Z",
                            finishedAt: "2026-07-25T00:01:20Z",
                        },
                    }),
                }),
            })
            mockGraphqlResponse(currentUserData)
            mockGraphqlResponse({
                projectSetupEstimate: {
                    breakdown: [],
                    modelEstimates: [],
                    estimatedCostMicros: 9_000_000,
                    estimatedMinutes: 14,
                    recommendedModel: "composer-2.5",
                },
            })
            mockGraphqlResponse({
                usageSummary: {
                    creditBalanceUsd: 20,
                    planCreditBalanceUsd: 5,
                    minimumTopUpUsd: 10,
                    maximumTopUpUsd: 1000,
                },
            })
            mockGraphqlResponse({
                prepareProjectSetupPlan: setupDraft({
                    name: "Dog Park",
                    status: "PLAN_READY",
                    planSummary: "## The plan",
                }),
            })
            mockGraphqlResponse({
                startProjectSetup: setupDraft({ name: "Dog Park", status: "QUEUED" }),
            })

            const resultPromise = run([
                "--json",
                "setup",
                "start",
                "A dog park site with memberships and events",
                "--yes",
                "--no-wait",
            ])
            // Two recovery polls, 5s apart.
            await vi.advanceTimersByTimeAsync(15_000)
            const exitCode = await resultPromise

            expect(exitCode).toBe(0)
            const output = JSON.parse(stdoutLines.join(""))
            expect(output).toEqual({ draftId: "psd_1", status: "QUEUED" })
            // The pipeline resumed from the recovered draft: plan + start ran.
            const startBody = JSON.parse(fetchMock.mock.calls.at(-1)![1].body)
            expect(startBody.query).toContain("startProjectSetup")
        } finally {
            vi.useRealTimers()
        }
    })

    it("topup mints a checkout link for the minimum amount by default", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 2,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
                recentEntries: [],
            },
        })
        mockGraphqlResponse({
            createUsageTopUpCheckoutSession: { url: "https://checkout.stripe.test/cs_topup" },
        })

        const exitCode = await run(["--json", "topup"])

        expect(exitCode).toBe(0)
        const topUpBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(topUpBody.variables.input).toEqual({ accountId: "acct_1", amountUsd: 10 })
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toEqual({
            checkoutUrl: "https://checkout.stripe.test/cs_topup",
            amountUsd: 10,
        })
    })

    it("topup rejects a non-numeric amount", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 2,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
                recentEntries: [],
            },
        })

        const exitCode = await run(["topup", "lots"])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("whole USD value")
    })

    it("topup --auto on toggles the setting without minting a checkout", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            setAutoTopUp: { autoTopUpEnabled: true, hasSavedPaymentMethod: false },
        })

        const exitCode = await run(["topup", "--auto", "on"])

        expect(exitCode).toBe(0)
        const toggleBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(toggleBody.query).toContain("setAutoTopUp")
        expect(toggleBody.variables.input).toEqual({ accountId: "acct_1", enabled: true })
        // No saved card yet: the user learns when the setting actually arms.
        expect(stderrLines.join("")).toContain("arms after your next completed checkout")
    })

    it("topup <amount> --auto on arms auto top-up through the checkout", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 2,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
                recentEntries: [],
            },
        })
        mockGraphqlResponse({
            createUsageTopUpCheckoutSession: { url: "https://checkout.stripe.test/cs_auto" },
        })

        const exitCode = await run(["--json", "topup", "20", "--auto", "on"])

        expect(exitCode).toBe(0)
        const topUpBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(topUpBody.variables.input).toEqual({
            accountId: "acct_1",
            amountUsd: 20,
            enableAutoTopUp: true,
        })
    })

    it("topup --wait streams the checkout link, then credited once the TOPUP entry lands", async () => {
        vi.useFakeTimers()
        try {
            mockGraphqlResponse(currentUserData)
            // The baseline read: one historical top-up that must not count.
            mockGraphqlResponse({
                usageSummary: {
                    creditBalanceUsd: 1,
                    planCreditBalanceUsd: 0.15,
                    minimumTopUpUsd: 10,
                    maximumTopUpUsd: 1000,
                    recentEntries: [
                        {
                            id: "ul_old",
                            entryType: "TOPUP",
                            amountUsd: 20,
                            createdTime: "2026-07-01T00:00:00Z",
                        },
                    ],
                },
            })
            mockGraphqlResponse({
                createUsageTopUpCheckoutSession: { url: "https://checkout.stripe.test/cs_wait" },
            })
            // First poll: the new TOPUP entry appeared (balance also moved,
            // but the entry id is the signal — concurrent builds debit).
            mockGraphqlResponse({
                usageSummary: {
                    creditBalanceUsd: 11,
                    planCreditBalanceUsd: 0.15,
                    minimumTopUpUsd: 10,
                    maximumTopUpUsd: 1000,
                    recentEntries: [
                        {
                            id: "ul_new",
                            entryType: "TOPUP",
                            amountUsd: 10,
                            createdTime: "2026-07-31T00:00:00Z",
                        },
                        {
                            id: "ul_old",
                            entryType: "TOPUP",
                            amountUsd: 20,
                            createdTime: "2026-07-01T00:00:00Z",
                        },
                    ],
                },
            })

            const resultPromise = run(["--json", "topup", "--wait"])
            await vi.advanceTimersByTimeAsync(5_000)
            const exitCode = await resultPromise

            expect(exitCode).toBe(0)
            const lines = stdoutLines
                .join("")
                .split("\n")
                .filter((line) => line.trim().length > 0)
                .map((line) => JSON.parse(line))
            expect(lines[0]).toEqual({
                event: "checkout",
                checkoutUrl: "https://checkout.stripe.test/cs_wait",
                amountUsd: 10,
            })
            expect(lines[1]).toEqual({
                event: "credited",
                creditedUsd: 10,
                balanceUsd: 11.15,
            })
        } finally {
            vi.useRealTimers()
        }
    })

    it("orgs create makes the new org the default and points at spaceboy start", async () => {
        mockGraphqlResponse({
            createAccount: {
                id: "acct_new",
                name: "Acme Projects",
                slug: "acme-projects",
                planCode: "FREE",
                billingStatus: "NONE",
                projectCount: 0,
                maxProjects: 1,
                canUseApi: true,
            },
        })

        const exitCode = await run(["orgs", "create", "--name", "Acme Projects"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(body.query).toContain("createAccount")
        expect(body.variables.input.fields).toEqual({
            name: "Acme Projects",
            type: "PERSONAL",
        })
        expect(body.variables.input.idempotencyKey).toBeTruthy()
        const config = JSON.parse(readFileSync(process.env["REPOBOT_CONFIG_PATH"]!, "utf8"))
        expect(config.accountId).toBe("acct_new")
        const diagnostics = stderrLines.join("")
        expect(diagnostics).toContain("Created organization Acme Projects")
        expect(diagnostics).toContain("Next: spaceboy start")
        expect(diagnostics).not.toContain("setup start")
    })

    const teamMember = (email: string, role: "OWNER" | "ADMIN" | "MEMBER", userId: string) => ({
        id: `acu_${userId}`,
        userId,
        accountId: "acct_1",
        role,
        projectScope: "ALL_PROJECTS",
        grantedProjectIds: [],
        email,
        firstName: "Pat",
        lastName: "Lee",
    })
    const pendingInvite = (email: string) => ({
        id: "inv_1",
        accountId: "acct_1",
        invitedEmail: email,
        invitedRole: "MEMBER",
        status: "PENDING",
        expiresAt: "2026-12-08T00:00:00Z",
        sentAt: "2026-12-01T00:00:00Z",
    })

    it("orgs members list prints members and pending invitations, and --json carries both", async () => {
        const team = {
            accountTeamMembers: [teamMember("owner@team.example", "OWNER", "usr_1")],
            accountPendingInvites: [pendingInvite("new@team.example")],
        }
        mockGraphqlResponse(team)
        expect(await run(["orgs", "members", "list"])).toBe(0)
        const table = stdoutLines.join("")
        expect(table).toContain("owner@team.example")
        expect(table).toContain("owner")
        expect(table).toContain("new@team.example")
        expect(table).toContain("2026-12-08T00:00:00Z")

        stdoutLines = []
        mockGraphqlResponse(team)
        expect(await run(["--json", "orgs", "members", "list", "--org", "acct_2"])).toBe(0)
        expect(fetchMock.mock.calls.at(-1)![1].headers["x-repobot-account"]).toBe("acct_2")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.members[0].email).toBe("owner@team.example")
        expect(output.pendingInvites[0].invitedEmail).toBe("new@team.example")
    })

    it("orgs members invite sends one MEMBER invite (lower-cased) and says what happens next", async () => {
        mockGraphqlResponse({ accountTeamMembers: [teamMember("owner@team.example", "OWNER", "usr_1")], accountPendingInvites: [] })
        mockGraphqlResponse({ createAccountInvites: [pendingInvite("second@team.example")] })

        const exitCode = await run(["orgs", "members", "invite", " Second@Team.example "])

        expect(exitCode).toBe(0)
        expect(variablesOf("createAccountInvites").input).toMatchObject({
            fields: { rows: [{ email: "second@team.example", role: "MEMBER" }] },
        })
        expect((variablesOf("createAccountInvites").input as { idempotencyKey: string }).idempotencyKey).toBeTruthy()
        const diagnostics = stderrLines.join("")
        expect(diagnostics).toContain("Invited second@team.example as a member")
        expect(diagnostics).toContain("development apps")
    })

    it("orgs members invite: an existing member is a no-op; a bad address never reaches the API", async () => {
        mockGraphqlResponse({ accountTeamMembers: [teamMember("pat@team.example", "MEMBER", "usr_2")], accountPendingInvites: [] })
        expect(await run(["--json", "orgs", "members", "invite", "pat@team.example"])).toBe(0)
        expect(JSON.parse(stdoutLines.join("")).status).toBe("already_member")
        expect(fetchMock.mock.calls.filter((call) => String(call[1].body).includes("createAccountInvites"))).toHaveLength(0)

        fetchMock.mockReset()
        expect(await run(["orgs", "members", "invite", "not-an-address"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("orgs members invite by someone who is not an owner or admin exits 4 with the server's reason", async () => {
        mockGraphqlResponse({ accountTeamMembers: [], accountPendingInvites: [] })
        mockGraphqlResponse(undefined, [
            { message: "Only account owners or admins can create team invites.", extensions: { code: "PERMISSION_DENIED" } },
        ])
        expect(await run(["orgs", "members", "invite", "x@team.example"])).toBe(4)
        expect(stderrLines.join("")).toContain("Only account owners or admins")
    })

    it("orgs members remove removes a member by address, or withdraws a pending invitation", async () => {
        mockGraphqlResponse({ accountTeamMembers: [teamMember("pat@team.example", "MEMBER", "usr_2")], accountPendingInvites: [] })
        mockGraphqlResponse({ removeAccountMember: teamMember("pat@team.example", "MEMBER", "usr_2") })
        expect(await run(["orgs", "members", "remove", "pat@team.example"])).toBe(0)
        expect(variablesOf("removeAccountMember").input).toMatchObject({ userId: "usr_2" })
        expect(stderrLines.join("")).toContain("Removed pat@team.example")

        mockGraphqlResponse({ accountTeamMembers: [], accountPendingInvites: [pendingInvite("new@team.example")] })
        mockGraphqlResponse({ revokeAccountInvite: { ...pendingInvite("new@team.example"), status: "REVOKED" } })
        expect(await run(["--json", "orgs", "members", "remove", "new@team.example"])).toBe(0)
        expect(variablesOf("revokeAccountInvite").input).toMatchObject({ inviteId: "inv_1" })
        expect(JSON.parse(stdoutLines.join("")).status).toBe("invite_revoked")
    })

    it("orgs members remove of an unknown address exits 1 without changing anything", async () => {
        mockGraphqlResponse({ accountTeamMembers: [], accountPendingInvites: [] })
        expect(await run(["orgs", "members", "remove", "nobody@team.example"])).toBe(1)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(stderrLines.join("")).toContain("neither a member")
    })

    it("orgs create rejects unknown organization types before calling the API", async () => {
        const exitCode = await run(["orgs", "create", "--name", "X", "--type", "cartel"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    const legacyUsageSummary = {
        usageSummary: {
            creditBalanceUsd: 10.34,
            planCreditBalanceUsd: 2,
            minimumTopUpUsd: 10,
            maximumTopUpUsd: 1000,
            autoTopUpEnabled: false,
            hasSavedPaymentMethod: false,
            autoTopUpFailed: false,
            autoTopUpThresholdUsd: 5,
            autoTopUpAmountUsd: 20,
        },
    }
    const legacyOfferings = {
        billingOfferings: [
            {
                code: "APP",
                name: "Premium",
                monthlyPriceUsd: 12,
                annualPriceUsd: 120,
                cadence: "per site / month",
                description: "A live site on your own audience",
                features: [],
                featured: true,
            },
        ],
    }

    it("billing shows an organization on its existing billing exactly what it showed before, offerings included", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse(legacyUsageSummary)
        mockGraphqlResponse({ usageBilling: { model: "LEGACY" } })
        mockGraphqlResponse(legacyOfferings)

        const exitCode = await run(["billing"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        // One model, never "FREE plan" / "0 paid" for an organization that pays.
        expect(output).toContain("pays on the earlier plans (1 pooled plan slot)")
        expect(output).not.toContain("FREE plan")
        expect(output).toContain("Credits: $12.34 available ($10.34 purchased + $2.00 plan)")
        expect(output).toContain("Auto top-up: off — enable with `spaceboy topup --auto on`")
        expect(output).toContain("$12/mo (per site / month)")
    })

    it("billing on the earlier plans lists what covers each project, complimentary slots, and the sweep's dated plan for an uncovered one (friction 48)", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse(legacyUsageSummary)
        mockGraphqlResponse({ usageBilling: { model: "LEGACY" } })
        mockGraphqlResponse(legacyOfferings)
        const lapse = {
            projectId: "prj_sandbox",
            environmentId: "env_sandbox",
            deploySlug: "northwind-sandbox",
            status: "READY",
            lapsedTime: "2026-11-30T07:00:00Z",
            offlineTime: "2026-12-14T07:00:00Z",
            finalWarningTime: "2026-12-23T07:00:00Z",
            deleteNotBefore: "2026-12-30T07:00:00Z",
            noticesDelivered: 1,
            finalWarningDeliveredTime: null,
            deletionHeldReason: "only 1 of the 2 required notices reached an owner by email",
        }
        mockGraphqlResponse({
            billingCoverage: {
                paidSiteQuantity: 0,
                paidAppQuantity: 0,
                complimentaryAppSlots: 1,
                complimentaryEnterprise: false,
                pooledSlots: 1,
                projects: [
                    { projectId: "prj_northwind", projectName: "Northwind", servesProduction: true, coveredBy: "OWN_SUBSCRIPTION", detail: "Its own subscription (sub_1, active).", monthlyPriceUsd: 10, stripeSubscriptionId: "sub_1", lapse: null },
                    { projectId: "prj_platform", projectName: "Platform", servesProduction: true, coveredBy: "POOLED_SLOT", detail: "A slot from the organization's pool (0 paid, 1 complimentary).", monthlyPriceUsd: null, stripeSubscriptionId: null, lapse: null },
                    { projectId: "prj_sandbox", projectName: "Northwind Sandbox", servesProduction: true, coveredBy: "NONE", detail: "Serving production with nothing paying for it.", monthlyPriceUsd: null, stripeSubscriptionId: null, lapse },
                ],
                plannedLapseActions: [lapse],
            },
        })

        expect(await run(["billing"])).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("Pooled plan slots: 0 paid, 1 complimentary")
        expect(output).not.toMatch(/0 paid sites|0 paid apps/)
        expect(output).toContain("Blocked on payment: Northwind Sandbox (`spaceboy deploy --project prj_sandbox --target production`)")
        expect(output).toMatch(/Northwind \(prj_northwind\)\s+serving\s+own subscription\s+\$10/)
        expect(output).toContain("slot from the pool")
        expect(output).toContain("NOT COVERED")
        expect(output).toContain("Planned for northwind-sandbox: offline 2026-12-14, final notice 2026-12-23, data deleted no earlier than 2026-12-30 (1 notice delivered). Deletion held: only 1 of the 2 required notices reached an owner by email.")
        // Offerings are asked for this organization (Enterprise is not offered where it cannot be bought).
        expect(variablesOf("billingOfferings")).toEqual({ accountId: "acct_1" })
    })

    it("topup --auto on --monthly-cap sets the owner's monthly ceiling on automatic top-ups", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ setAutoTopUp: { autoTopUpEnabled: true, hasSavedPaymentMethod: true, autoTopUpMonthlyCapUsd: 60 } })
        expect(await run(["topup", "--auto", "on", "--monthly-cap", "60"])).toBe(0)
        expect(variablesOf("setAutoTopUp")).toEqual({ input: { accountId: "acct_1", enabled: true, monthlyCapUsd: 60 } })
        expect([...stdoutLines, ...stderrLines].join("")).toContain("at most $60 a month")
        expect(await run(["topup", "--monthly-cap", "60"])).toBe(2)
    })

    it("billing --json keeps today's shape (with offerings) for an existing subscriber and against a server without the per-project model", async () => {
        for (const usageBilling of [{ usageBilling: { model: "LEGACY" } }, undefined]) {
            stdoutLines.length = 0
            mockGraphqlResponse(currentUserData)
            mockGraphqlResponse(legacyUsageSummary)
            if (usageBilling) {
                mockGraphqlResponse(usageBilling)
            } else {
                mockGraphqlResponse(undefined, [{ message: 'Cannot query field "usageBilling" on type "Query".' }])
            }
            mockGraphqlResponse(legacyOfferings)

            expect(await run(["--json", "billing"])).toBe(0)
            const output = JSON.parse(stdoutLines.join(""))
            expect(Object.keys(output).sort()).toEqual(["account", "model", "offerings", "projects", "usage"])
            expect(output.model).toBe("EARLIER_PLANS")
            expect(output.account.planCode).toBe(undefined)
            expect(output.account.summary).toBe("pays on the earlier plans (1 pooled plan slot)")
            expect(output.offerings[0].code).toBe("APP")
        }
    })

    it("billing for an organization billed through the App Store says where to manage it and offers no web plan", async () => {
        const appleUser = structuredClone(currentUserData)
        appleUser.currentUser.currentAccount = { ...appleUser.currentUser.currentAccount, billingProvider: "APPLE" } as typeof appleUser.currentUser.currentAccount
        mockGraphqlResponse(appleUser)
        mockGraphqlResponse(legacyUsageSummary)
        mockGraphqlResponse({ usageBilling: { model: "LEGACY", billedThrough: "APPLE" } })

        expect(await run(["billing"])).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("Billed through the App Store")
        expect(output).toContain("Settings > Apple ID > Subscriptions")
        expect(output).not.toContain("OFFERING")
        // No offerings were even fetched.
        expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("billingOfferings")

        stdoutLines.length = 0
        mockGraphqlResponse(appleUser)
        mockGraphqlResponse(legacyUsageSummary)
        mockGraphqlResponse({ usageBilling: { model: "LEGACY", billedThrough: "APPLE" } })
        expect(await run(["--json", "billing"])).toBe(0)
        const json = JSON.parse(stdoutLines.join(""))
        expect(json.offerings).toEqual([])
        expect(json.account.billedThrough).toBe("APPLE")
    })

    it("billing buy mints an offering checkout link that returns to the dashboard", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            createBillingOfferingCheckout: {
                url: "https://checkout.stripe.test/cs_offering",
                mode: "CHECKOUT",
            },
        })

        const exitCode = await run(["--json", "billing", "buy", "business", "--interval", "year"])

        expect(exitCode).toBe(0)
        const body = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(body.query).toContain("createBillingOfferingCheckout")
        expect(body.variables.input.accountId).toBe("acct_1")
        expect(body.variables.input.offering).toBe("BUSINESS")
        expect(body.variables.input.interval).toBe("YEAR")
        expect(body.variables.input.idempotencyKey).toBeTruthy()
        // The billing page reconciles the subscription on ?checkout=success.
        expect(body.variables.input.successUrl).toContain(
            "/organization/billing?org=acme&checkout=success",
        )
        expect(body.variables.input.cancelUrl).toContain("checkout=canceled")
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toEqual({
            checkoutUrl: "https://checkout.stripe.test/cs_offering",
            offering: "BUSINESS",
            interval: "YEAR",
            mode: "CHECKOUT",
        })
    })

    it("billing buy reports SWAPPED purchases as already applied, with no link", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            createBillingOfferingCheckout: {
                url: "https://spaceboy.test/organization/billing",
                mode: "SWAPPED",
            },
        })

        const exitCode = await run(["--json", "billing", "buy", "site", "--project", "prj_1"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toEqual({ offering: "SITE", interval: "MONTH", mode: "SWAPPED" })
        const checkout = JSON.parse((fetchMock.mock.calls[1]![1] as { body: string }).body)
        expect(checkout.variables.input).toMatchObject({ projectId: "prj_1", offering: "SITE" })
    })

    it("billing buy app needs a project (slots are per project) and says how to name one", async () => {
        const exitCode = await run(["--json", "billing", "buy", "app"])

        expect(exitCode).toBe(2)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.message).toContain("--project <projectId>")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("a deploy's paywall names the refused project in the billing publish command", async () => {
        mockGraphqlResponse(undefined, [
            {
                message:
                    "This project uses accounts or a database, so it publishes as a Premium app. Publishing it is $20/month — head to Publish to add it.",
                extensions: { code: "FAILED_PRECONDITION" },
            },
        ])

        const exitCode = await run(["--json", "deploy", "--project", "prj_9", "--no-wait"])

        expect(exitCode).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.action).toEqual({
            kind: "run_command",
            value: "spaceboy billing publish --project prj_9 --wait",
        })
    })

    it("billing buy explains retired plan tiers, and free points at the portal", async () => {
        const retiredExit = await run(["billing", "buy", "pro"])
        expect(retiredExit).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(stderrLines.join("")).toContain("spaceboy billing buy site|app|business")

        const freeExit = await run(["billing", "buy", "free"])
        expect(freeExit).toBe(2)
        expect(stderrLines.join("")).toContain("billing portal")
    })

    it("billing buy business is a no-op when the unlock is already active", async () => {
        const businessUser = structuredClone(currentUserData)
        businessUser.currentUser.currentAccount.planCode = "BUSINESS"
        mockGraphqlResponse(businessUser)

        const exitCode = await run(["billing", "buy", "business"])

        expect(exitCode).toBe(0)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(stderrLines.join("")).toContain("already has the Enterprise unlock")
    })

    it("billing upgrade stays as an alias for billing buy", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            createBillingOfferingCheckout: {
                url: "https://checkout.stripe.test/cs_alias",
                mode: "CHECKOUT",
            },
        })

        const exitCode = await run(["--json", "billing", "upgrade", "business"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.checkoutUrl).toBe("https://checkout.stripe.test/cs_alias")
    })

    it("a rate limit (RESOURCE_EXHAUSTED without the credit-wall prefix) is not shown as out of credits", async () => {
        process.env["REPOBOT_ACCOUNT"] = "acct_1"
        mockGraphqlResponse(undefined, [
            {
                message: "GitHub is rate-limiting repository writes and the next 3 minutes are already booked by other projects. Nothing was changed; try again in 3 minutes.",
                extensions: { code: "RESOURCE_EXHAUSTED" },
            },
        ])

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(1)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.message).toContain("try again in 3 minutes")
        expect(output.error.message).not.toContain("available")
        // No usage summary or checkout was requested for it.
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("out-of-credits errors gain the balance and a minted checkout link on any command", async () => {
        process.env["REPOBOT_ACCOUNT"] = "acct_1"
        mockGraphqlResponse(undefined, [
            {
                message: "Out of usage credits. Top up on the Usage page to continue.",
                extensions: { code: "RESOURCE_EXHAUSTED" },
            },
        ])
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 1,
                planCreditBalanceUsd: 0.15,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
            },
        })
        mockGraphqlResponse({
            createUsageTopUpCheckoutSession: { url: "https://checkout.stripe.test/cs_wall" },
        })

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(1)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("RESOURCE_EXHAUSTED")
        expect(output.error.message).toContain("$1.15 available")
        expect(output.error.message).toContain("https://checkout.stripe.test/cs_wall")
        expect(output.error.action).toEqual({
            kind: "open_url",
            value: "https://checkout.stripe.test/cs_wall",
        })
        // The minted amount defaults to the minimum when no estimate is present.
        const mintBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(mintBody.variables.input).toEqual({ accountId: "acct_1", amountUsd: 10 })
    })

    it("out-of-credits enrichment sizes the top-up to the estimate in the message", async () => {
        process.env["REPOBOT_ACCOUNT"] = "acct_1"
        mockGraphqlResponse(undefined, [
            {
                message:
                    "Out of usage credits. Setting up this project runs agents on your usage credits (estimated ~$25.50); top up to start.",
                extensions: { code: "RESOURCE_EXHAUSTED" },
            },
        ])
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 2,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
            },
        })
        mockGraphqlResponse({
            createUsageTopUpCheckoutSession: { url: "https://checkout.stripe.test/cs_sized" },
        })

        const exitCode = await run(["whoami"])

        expect(exitCode).toBe(1)
        // ceil(25.50 - 2.00) = 24, above the $10 minimum.
        const mintBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(mintBody.variables.input).toEqual({ accountId: "acct_1", amountUsd: 24 })
        expect(stderrLines.join("")).toContain("https://checkout.stripe.test/cs_sized")
    })

    it("out-of-credits enrichment failures never mask the original error", async () => {
        process.env["REPOBOT_ACCOUNT"] = "acct_1"
        mockGraphqlResponse(undefined, [
            {
                message: "Out of usage credits. Top up on the Usage page to continue.",
                extensions: { code: "RESOURCE_EXHAUSTED" },
            },
        ])
        // The usageSummary follow-up itself fails (e.g. Stripe unconfigured).
        mockGraphqlResponse(undefined, [{ message: "Internal error." }])

        const exitCode = await run(["whoami"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("Out of usage credits")
    })

    it("topup --charge charges the saved card without a checkout round-trip", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 2,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
                hasSavedPaymentMethod: true,
            },
        })
        mockGraphqlResponse({
            chargeUsageTopUp: { amountUsd: 25, creditBalanceUsd: 27 },
        })

        const exitCode = await run(["--json", "topup", "25", "--charge"])

        expect(exitCode).toBe(0)
        const chargeBody = JSON.parse(fetchMock.mock.calls[2]![1].body)
        expect(chargeBody.query).toContain("chargeUsageTopUp")
        expect(chargeBody.variables.input.accountId).toBe("acct_1")
        expect(chargeBody.variables.input.amountUsd).toBe(25)
        expect(chargeBody.variables.input.idempotencyKey).toBeTruthy()
        const output = JSON.parse(stdoutLines.join(""))
        expect(output).toEqual({ chargedUsd: 25, creditBalanceUsd: 27 })
    })

    it("topup --charge without a saved card points at checkout first", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 2,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
                hasSavedPaymentMethod: false,
            },
        })

        const exitCode = await run(["topup", "25", "--charge"])

        expect(exitCode).toBe(1)
        expect(stderrLines.join("")).toContain("No card is saved")
        expect(stderrLines.join("")).toContain("spaceboy topup 25")
        // No charge mutation was attempted.
        expect(fetchMock.mock.calls).toHaveLength(2)
    })

    it("topup --charge refuses to combine with --wait", async () => {
        mockGraphqlResponse(currentUserData)

        const exitCode = await run(["topup", "25", "--charge", "--wait"])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("doesn't combine")
    })

    it("out-of-credits enrichment suggests topup --charge when a card is saved", async () => {
        process.env["REPOBOT_ACCOUNT"] = "acct_1"
        mockGraphqlResponse(undefined, [
            {
                message:
                    "Out of usage credits. Setting up this project runs agents on your usage credits (estimated ~$25.50); top up to start.",
                extensions: { code: "RESOURCE_EXHAUSTED" },
            },
        ])
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 2,
                planCreditBalanceUsd: 0,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
                hasSavedPaymentMethod: true,
            },
        })

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(1)
        // No checkout link is minted: the charge command replaces the wall.
        expect(fetchMock.mock.calls).toHaveLength(2)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.message).toContain("spaceboy topup 24 --charge")
        expect(output.error.action).toEqual({
            kind: "run_command",
            value: "spaceboy topup 24 --charge",
        })
    })

    it("out-of-credits enrichment reads server-attached extensions without follow-up queries", async () => {
        process.env["REPOBOT_ACCOUNT"] = "acct_1"
        mockGraphqlResponse(undefined, [
            {
                message: "Out of usage credits. Top up on the Usage page to continue.",
                extensions: {
                    code: "RESOURCE_EXHAUSTED",
                    usage: {
                        creditBalanceUsd: 1,
                        planCreditBalanceUsd: 0.5,
                        minimumTopUpUsd: 10,
                        maximumTopUpUsd: 1000,
                        hasSavedPaymentMethod: true,
                        estimatedCostUsd: 26.5,
                    },
                },
            },
        ])

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(1)
        // Everything needed rode the error itself: exactly one API call.
        expect(fetchMock.mock.calls).toHaveLength(1)
        const output = JSON.parse(stdoutLines.join(""))
        // ceil(26.50 - 1.50) = 25, from the structured estimate.
        expect(output.error.action).toEqual({
            kind: "run_command",
            value: "spaceboy topup 25 --charge",
        })
    })

    it("publish paywall errors point at billing publish", async () => {
        mockGraphqlResponse(undefined, [
            {
                message:
                    "This project uses accounts or a database, so it publishes as an app. Publishing it is $29/month — head to Publish to add it.",
                extensions: { code: "FAILED_PRECONDITION" },
            },
        ])

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.exitCode).toBe(4)
        expect(output.error.message).toContain("spaceboy billing publish --wait")
        expect(output.error.action).toEqual({
            kind: "run_command",
            value: "spaceboy billing publish --wait",
        })
    })

    it.each([
        "This project uses accounts or a database, so it publishes as a Premium app. Publishing it is $20/month — head to Publish to add it.",
        "This template is Premium — it includes managed features Spaceboy runs for you. Publishing it is $20/month — head to Publish to add it.",
    ])("today's Premium publish refusal points at billing publish: %s", async (message) => {
        mockGraphqlResponse(undefined, [{ message, extensions: { code: "FAILED_PRECONDITION" } }])

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy billing publish --wait" })
    })

    it("a publish refusal is recognised by its structured code, whatever its wording", async () => {
        mockGraphqlResponse(undefined, [
            {
                message: "Any wording at all: the server may change it freely.",
                extensions: { code: "FAILED_PRECONDITION", publishRequired: { code: "PUBLISH_REQUIRED", offering: "APP" } },
            },
        ])
        expect(await run(["--json", "whoami"])).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy billing publish --wait" })
    })

    it("Business-unlock paywall errors point at billing buy business", async () => {
        mockGraphqlResponse(undefined, [
            {
                message:
                    "Audit logs are part of the Enterprise unlock. Add Enterprise to track actions across your organization.",
                extensions: { code: "FAILED_PRECONDITION" },
            },
        ])

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.action).toEqual({
            kind: "run_command",
            value: "spaceboy billing buy business",
        })
    })

    it("--json failures print a structured error object on stdout", async () => {
        delete process.env["REPOBOT_API_KEY"]

        const exitCode = await run(["--json", "whoami"])

        expect(exitCode).toBe(3)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.exitCode).toBe(3)
        expect(output.error.message).toContain("Not logged in")
        // Humans watching stderr still get the prose.
        expect(stderrLines.join("")).toContain("Not logged in")
    })

    // --- actions (the platform action surface for in-pod agents) ---

    const catalogData = {
        agentActionCatalog: [
            {
                kind: "SET_AUTO_TOP_UP",
                toolName: "propose_set_auto_top_up",
                description: "Propose turning automatic top-ups on or off. Always carded.",
                parametersSchemaJson: JSON.stringify({
                    type: "object",
                    properties: { enabled: { type: "boolean" } },
                    required: ["enabled"],
                }),
                consequenceClass: "REVERSIBLE",
            },
            {
                kind: "CREATE_STORE_PRODUCT",
                toolName: "propose_create_store_product",
                description: "Propose creating a Shopify product. Needs a connected store.",
                parametersSchemaJson: JSON.stringify({ type: "object", properties: {} }),
                consequenceClass: "REVERSIBLE",
            },
        ],
    }

    it("actions list renders the catalog with the propose contract", async () => {
        mockGraphqlResponse(catalogData)
        const exitCode = await run(["actions", "list"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("SET_AUTO_TOP_UP")
        expect(output).toContain("CREATE_STORE_PRODUCT")
        expect(output).toContain("nothing runs until they confirm")
    })

    it("actions list --json parses each schema into the payload", async () => {
        mockGraphqlResponse(catalogData)
        const exitCode = await run(["--json", "actions", "list"])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.actions).toHaveLength(2)
        const entry = output.actions.find(
            (candidate: { kind: string }) => candidate.kind === "SET_AUTO_TOP_UP",
        )
        expect(entry.parametersSchema.required).toEqual(["enabled"])
        expect(entry.parametersSchemaJson).toBeUndefined()
    })

    it("actions propose cards the run's conversation from the environment", async () => {
        process.env["REPOBOT_CONVERSATION"] = "cnv_run_1"
        try {
            mockGraphqlResponse(catalogData)
            mockGraphqlResponse({
                proposeChatAgentAction: {
                    id: "cta_1",
                    conversationId: "cnv_run_1",
                    kind: "SET_AUTO_TOP_UP",
                    consequenceClass: "REVERSIBLE",
                    title: "Turn on auto top-up",
                    summary: "Charges the saved card automatically when credits run out.",
                    status: "PROPOSED",
                    costEstimateUsd: null,
                    resultSummary: null,
                    error: null,
                    choices: null,
                },
            })
            const exitCode = await run([
                "actions",
                "propose",
                // Lowercase on purpose: kinds normalize like plan args do.
                "set_auto_top_up",
                "--args-json",
                '{"enabled":true}',
            ])

            expect(exitCode).toBe(0)
            const proposeRequest = JSON.parse(fetchMock.mock.calls[1]![1].body)
            expect(proposeRequest.variables.input.conversationId).toBe("cnv_run_1")
            expect(proposeRequest.variables.input.kind).toBe("SET_AUTO_TOP_UP")
            expect(proposeRequest.variables.input.argumentsJson).toBe('{"enabled":true}')
            const output = stdoutLines.join("")
            expect(output).toContain("Turn on auto top-up")
            // The contract line the agent must relay instead of claiming success.
            expect(output).toContain("do not claim the action happened")
        } finally {
            delete process.env["REPOBOT_CONVERSATION"]
        }
    })

    it("actions propose without a conversation fails with the anchoring hint", async () => {
        delete process.env["REPOBOT_CONVERSATION"]
        const exitCode = await run(["actions", "propose", "SET_AUTO_TOP_UP"])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("--conversation <conversationId>")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("actions read lists tools bare and runs one with arguments", async () => {
        mockGraphqlResponse({
            agentReadTools: [
                {
                    name: "get_store_overview",
                    description: "The connected Shopify store at a glance. Read this first.",
                    parametersSchemaJson: JSON.stringify({ type: "object", properties: {} }),
                },
            ],
        })
        let exitCode = await run(["actions", "read"])
        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("get_store_overview")

        stdoutLines.length = 0
        mockGraphqlResponse({
            runAgentReadTool: {
                resultJson: JSON.stringify({ connected: false, note: "No store connected." }),
            },
        })
        exitCode = await run(["--json", "actions", "read", "get_store_overview"])
        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.result.connected).toBe(false)
        const request = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(request.variables.input.toolName).toBe("get_store_overview")
    })

    it("actions write lists tools bare and runs one anchored to the conversation", async () => {
        mockGraphqlResponse({
            agentWriteTools: [
                {
                    name: "update_managed_content",
                    description:
                        "Replace one managed business-content domain wholesale. TRUSTED write with one-tap Undo.",
                    parametersSchemaJson: JSON.stringify({ type: "object", properties: {} }),
                },
            ],
        })
        let exitCode = await run(["actions", "write"])
        expect(exitCode).toBe(0)
        expect(stdoutLines.join("")).toContain("update_managed_content")

        stdoutLines.length = 0
        mockGraphqlResponse({
            runAgentWriteTool: {
                resultJson: JSON.stringify({
                    domain: "schedule",
                    updated: true,
                    note: "A result card with one-tap Undo was shown to the user in this chat.",
                }),
            },
        })
        exitCode = await run([
            "--json",
            "actions",
            "write",
            "update_managed_content",
            "--args-json",
            '{"domain":"schedule","payload":{"sessions":[]}}',
            "--conversation",
            "cv_123",
        ])
        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.result.updated).toBe(true)
        const request = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(request.variables.input.toolName).toBe("update_managed_content")
        expect(request.variables.input.conversationId).toBe("cv_123")
        expect(request.variables.input.argumentsJson).toBe(
            '{"domain":"schedule","payload":{"sessions":[]}}',
        )
    })

    it("actions write without a conversation fails before touching the network", async () => {
        delete process.env["REPOBOT_CONVERSATION"]
        const exitCode = await run([
            "actions",
            "write",
            "update_managed_content",
            "--args-json",
            "{}",
        ])

        expect(exitCode).toBe(2)
        expect(stderrLines.join("")).toContain("--conversation <conversationId>")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("app signin mints a TEST session for the default persona and prints the token", async () => {
        mockGraphqlResponse({
            mintDevAppSession: {
                accessToken: "eyJ.mock.token",
                tokenType: "bearer",
                expiresInSeconds: 900,
                email: "test-user@myapp-dev.dev.spaceboy.test",
                graphqlUrl: "https://myapp-dev.example.app/graphql",
                environmentId: "env_dev",
                persona: "test-user",
                personaRoles: [],
                testSession: true,
            },
        })

        const exitCode = await run(["app", "signin", "--project", "prj_1", "--file", join(configDir, "none.json")])
            .catch(() => -1)
        // An explicit --file that does not exist is a usage error...
        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()

        // ...while no file at all just uses the default persona.
        const ok = await run(["app", "signin", "--project", "prj_1"])
        expect(ok).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("eyJ.mock.token")
        expect(output).toContain("TEST session")
        expect(output).toContain("test-user@myapp-dev.dev.spaceboy.test")
        expect(output).toContain("https://myapp-dev.example.app/graphql")
        const mintBody = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(mintBody.variables.input.projectId).toBe("prj_1")
        expect(mintBody.variables.input.persona).toBeUndefined()
        expect(mintBody.variables.input.email).toBeUndefined()
    })

    it("app signin --persona sends the declared persona's roles; an undeclared one is refused offline", async () => {
        const file = join(configDir, "spaceboy.verify.json")
        writeFileSync(
            file,
            JSON.stringify({
                personas: { manager: { displayName: "Test Manager", roles: ["manager", "operator"] } },
                steps: [],
            }),
        )
        const refused = await run(["app", "signin", "--project", "prj_1", "--persona", "intruder", "--file", file])
        expect(refused).toBe(2)
        expect(stderrLines.join("")).toContain('Persona "intruder" is not declared')
        expect(fetchMock).not.toHaveBeenCalled()

        mockGraphqlResponse({
            mintDevAppSession: {
                accessToken: "eyJ.manager",
                tokenType: "bearer",
                expiresInSeconds: 900,
                email: "manager@myapp-dev.dev.spaceboy.test",
                graphqlUrl: "https://myapp-dev.example.app/graphql",
                environmentId: "env_dev",
                persona: "manager",
                personaRoles: ["manager", "operator"],
                testSession: true,
            },
        })
        const exitCode = await run(["--json", "app", "signin", "--project", "prj_1", "--persona", "manager", "--file", file])
        expect(exitCode).toBe(0)
        const mintBody = JSON.parse(fetchMock.mock.calls[0]![1].body)
        expect(mintBody.variables.input.persona).toEqual({
            name: "manager",
            roles: ["manager", "operator"],
            displayName: "Test Manager",
        })
        expect(JSON.parse(stdoutLines.join("")).testSession).toBe(true)
    })

    it("app signin refuses production before touching the network", async () => {
        const exitCode = await run(["app", "signin", "--project", "prj_1", "--env", "prod"])
        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("app request mints a session then posts the query to the deployed app", async () => {
        mockGraphqlResponse({
            mintDevAppSession: {
                accessToken: "eyJ.mock.token",
                tokenType: "bearer",
                expiresInSeconds: 900,
                email: "test-user@myapp-dev.dev.spaceboy.test",
                graphqlUrl: "https://myapp-dev.example.app/graphql",
                environmentId: "env_dev",
            },
        })
        // The probe request to the deployed app itself.
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({ data: { me: { email: "test-user@myapp-dev.dev.spaceboy.test" } } }),
        })

        const exitCode = await run([
            "app",
            "request",
            "--project",
            "prj_1",
            "--query",
            "query { me { email } }",
            "--variables",
            "{}",
        ])

        expect(exitCode).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.data.me.email).toBe("test-user@myapp-dev.dev.spaceboy.test")
        // Second fetch goes to the app endpoint with the minted bearer token.
        const [appUrl, appInit] = fetchMock.mock.calls[1]!
        expect(appUrl).toBe("https://myapp-dev.example.app/graphql")
        expect(appInit.headers.authorization).toBe("bearer eyJ.mock.token")
        const appBody = JSON.parse(appInit.body)
        expect(appBody.query).toBe("query { me { email } }")
    })

    it("app token create mints a test session, calls createAccessToken on the app and prints the secret once", async () => {
        mockGraphqlResponse({
            mintDevAppSession: {
                accessToken: "eyJ.mock.token",
                tokenType: "bearer",
                expiresInSeconds: 900,
                email: "test-user@myapp-dev.dev.spaceboy.test",
                graphqlUrl: "https://myapp-dev.example.app/graphql",
                environmentId: "env_dev",
            },
        })
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                data: {
                    createAccessToken: {
                        secret: "sbat_secret",
                        accessToken: {
                            id: "aatk_1",
                            name: "nightly",
                            displayPrefix: "sbat_secr",
                            readOnly: true,
                            operator: false,
                            expiresTime: "2027-01-10T00:00:00.000Z",
                        },
                    },
                },
            }),
        })

        const exitCode = await run([
            "app",
            "token",
            "create",
            "--project",
            "prj_1",
            "--name",
            "nightly",
            "--days",
            "30",
            "--read-only",
        ])

        expect(exitCode).toBe(0)
        expect(stdoutLines.join("\n")).toContain("sbat_secret")
        const [appUrl, appInit] = fetchMock.mock.calls[1]!
        expect(appUrl).toBe("https://myapp-dev.example.app/graphql")
        expect(appInit.headers.authorization).toBe("bearer eyJ.mock.token")
        const appBody = JSON.parse(appInit.body)
        expect(appBody.query).toContain("createAccessToken")
        expect(appBody.variables.input).toEqual({ name: "nightly", expiresInDays: 30, readOnly: true, operator: false })
    })

    it("app token create refuses an out-of-range --days before touching the network", async () => {
        const exitCode = await run(["app", "token", "create", "--project", "prj_1", "--name", "x", "--days", "400"])
        expect(exitCode).not.toBe(0)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("app token revoke reports the app's refusal", async () => {
        mockGraphqlResponse({
            mintDevAppSession: {
                accessToken: "eyJ.mock.token",
                tokenType: "bearer",
                expiresInSeconds: 900,
                email: "test-user@myapp-dev.dev.spaceboy.test",
                graphqlUrl: "https://myapp-dev.example.app/graphql",
                environmentId: "env_dev",
            },
        })
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({ errors: [{ message: "No such access token.", extensions: { code: "NOT_FOUND" } }] }),
        })

        const exitCode = await run(["app", "token", "revoke", "aatk_missing", "--project", "prj_1"])

        expect(exitCode).not.toBe(0)
        const appBody = JSON.parse(fetchMock.mock.calls[1]![1].body)
        expect(appBody.variables.input).toEqual({ objectId: "aatk_missing" })
    })

    it("app token create explains a step-up refusal for the kept sign-in", async () => {
        writeFileSync(
            join(configDir, "app-sessions.json"),
            JSON.stringify({
                prj_1: {
                    projectId: "prj_1",
                    environmentId: "env_dev",
                    email: "me@example.com",
                    accessToken: "eyJ.kept",
                    tokenType: "bearer",
                    refreshToken: "r",
                    expiresAt: Date.now() + 3_600_000,
                    graphqlUrl: "https://myapp-dev.example.app/graphql",
                    authUrl: "https://myapp-dev.example.app/auth",
                },
            }),
        )
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                errors: [{ message: "Sign in again to create this token.", extensions: { code: "FAILED_PRECONDITION" } }],
            }),
        })

        const exitCode = await run(["app", "token", "create", "--project", "prj_1", "--name", "rw"])

        expect(exitCode).not.toBe(0)
        expect(stderrLines.join("\n")).toContain("spaceboy app signin --project prj_1 --email me@example.com --send-code")
    })

    it("app request refuses production before touching the network", async () => {
        const exitCode = await run([
            "app",
            "request",
            "--project",
            "prj_1",
            "--env",
            "prod",
            "--query",
            "query { me { email } }",
        ])

        expect(exitCode).not.toBe(0)
        expect(stderrLines.join("")).toContain("never probe targets")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    describe("app verify", () => {
        const verifyFile = {
            personas: { member: { displayName: "Test Member", roles: ["member"] } },
            steps: [
                { name: "home page", http: { base: "site", path: "/" }, expect: { bodyIncludes: "<title>" } },
                {
                    name: "anonymous refused",
                    graphql: { query: "query { currentUser { id } }" },
                    expect: { errorCode: "UNAUTHENTICATED" },
                },
                {
                    name: "member sees self",
                    as: "member",
                    graphql: { query: "query { currentUser { id email } }" },
                    expect: { json: { "data.currentUser.email": { endsWith: ".spaceboy.test" } } },
                },
                {
                    name: "member creates a note",
                    as: "member",
                    graphql: { query: "mutation { createNote(input: {}) { id } }" },
                    expect: { json: { "data.createNote.id": { exists: true } } },
                },
            ],
        }

        function writeVerifyFile(content: unknown): string {
            const file = join(configDir, "spaceboy.verify.json")
            writeFileSync(file, JSON.stringify(content))
            return file
        }

        function mockInfrastructure(environmentMode: string = "DEVELOPMENT"): void {
            mockGraphqlResponse({
                environmentInfrastructure: {
                    environmentMode,
                    id: "efi_1",
                    environmentId: "env_dev",
                    status: "READY",
                    deploySlug: "myapp-dev",
                    hostingUrl: "https://myapp-dev.web.app",
                    graphqlUrl: "https://fn.example/myapp-dev__graphql__request__api",
                    failureReason: null,
                },
            })
        }

        function mockAppResponse(status: number, body: unknown): void {
            const text = typeof body === "string" ? body : JSON.stringify(body)
            fetchMock.mockResolvedValueOnce({ status, ok: status < 300, text: async () => text })
        }

        const memberSession = {
            mintDevAppSession: {
                accessToken: "eyJ.member",
                tokenType: "bearer",
                expiresInSeconds: 900,
                email: "member@myapp-dev.dev.spaceboy.test",
                graphqlUrl: "https://fn.example/myapp-dev__graphql__request__api",
                environmentId: "env_dev",
                persona: "member",
                personaRoles: ["member"],
                testSession: true,
            },
        }

        it("runs every step on development, signing in once per persona, and reports JSON", async () => {
            const file = writeVerifyFile(verifyFile)
            mockInfrastructure()
            mockAppResponse(200, "<html><title>App</title></html>")
            mockAppResponse(401, { errors: [{ message: "Sign in", extensions: { code: "UNAUTHENTICATED" } }] })
            mockGraphqlResponse(memberSession)
            mockAppResponse(200, { data: { currentUser: { id: "u1", email: "member@myapp-dev.dev.spaceboy.test" } } })
            mockAppResponse(200, { data: { createNote: { id: "n1" } } })

            const exitCode = await run([
                "--json", "app", "verify", "--project", "prj_1", "--environment", "env_dev", "--file", file,
            ])

            expect(exitCode).toBe(0)
            const report = JSON.parse(stdoutLines.join(""))
            expect(report.ok).toBe(true)
            expect(report.passed).toBe(4)
            expect(report.steps.map((step: { status: string }) => step.status)).toEqual(["pass", "pass", "pass", "pass"])
            // One mint for the persona, with its declared roles.
            const mintCalls = fetchMock.mock.calls.filter(([, init]) =>
                String(init?.body ?? "").includes("CliMintDevAppSession"),
            )
            expect(mintCalls).toHaveLength(1)
            expect(JSON.parse(mintCalls[0]![1].body).variables.input).toMatchObject({
                projectId: "prj_1",
                environmentId: "env_dev",
                persona: { name: "member", roles: ["member"] },
            })
            // The session goes only to the app's API, never to the site.
            const [siteUrl, siteInit] = fetchMock.mock.calls[1]!
            expect(siteUrl).toBe("https://myapp-dev.web.app/")
            expect(siteInit.headers.authorization).toBeUndefined()
            const [, anonymousInit] = fetchMock.mock.calls[2]!
            expect(anonymousInit.headers.authorization).toBeUndefined()
            const [memberUrl, memberInit] = fetchMock.mock.calls[4]!
            expect(memberUrl).toBe("https://fn.example/myapp-dev__graphql__request__api")
            expect(memberInit.headers.authorization).toBe("bearer eyJ.member")
        })

        it("exits 1 with the per-step report when a step fails", async () => {
            const file = writeVerifyFile({ steps: [verifyFile.steps[1]] })
            mockInfrastructure()
            mockAppResponse(200, { data: { currentUser: { id: "leak" } } })

            const exitCode = await run([
                "--json", "app", "verify", "--project", "prj_1", "--environment", "env_dev", "--file", file,
            ])

            expect(exitCode).toBe(1)
            const output = JSON.parse(stdoutLines.join(""))
            expect(output.error.details.failed).toBe(1)
            expect(output.error.details.steps[0].failures[0]).toContain("expected UNAUTHENTICATED")
        })

        it("on production runs only anonymous read steps and never mints a session", async () => {
            const file = writeVerifyFile(verifyFile)
            mockInfrastructure("PRODUCTION")
            mockAppResponse(200, "<html><title>App</title></html>")
            mockAppResponse(401, { errors: [{ message: "Sign in", extensions: { code: "UNAUTHENTICATED" } }] })

            const exitCode = await run([
                "--json", "app", "verify", "--project", "prj_1", "--env", "prod", "--environment", "env_prod", "--file", file,
            ])

            expect(exitCode).toBe(0)
            const report = JSON.parse(stdoutLines.join(""))
            expect(report.target).toBe("production")
            expect(report.passed).toBe(2)
            expect(report.skipped).toBe(2)
            expect(report.steps[2].reason).toContain("no test sessions")
            expect(
                fetchMock.mock.calls.some(([, init]) => String(init?.body ?? "").includes("CliMintDevAppSession")),
            ).toBe(false)
        })

        it("applies production rules from the environment's real mode, whatever --env says", async () => {
            const file = writeVerifyFile({
                personas: verifyFile.personas,
                steps: [
                    verifyFile.steps[2],
                    { name: "sneaky", graphql: { query: ",mutation { wipe }" } },
                    { name: "two ops", graphql: { query: 'query { a(s: "#") } mutation { wipe }' } },
                    { name: "live", graphql: { query: "subscription { events { id } }" } },
                    verifyFile.steps[1],
                ],
            })
            // The default --env dev, but the id names a production environment.
            mockInfrastructure("PRODUCTION")
            mockAppResponse(401, { errors: [{ message: "Sign in", extensions: { code: "UNAUTHENTICATED" } }] })

            const exitCode = await run([
                "--json", "app", "verify", "--project", "prj_1", "--environment", "env_prod", "--file", file,
            ])

            expect(exitCode).toBe(0)
            const report = JSON.parse(stdoutLines.join(""))
            expect(report.target).toBe("production")
            expect(report.steps.map((step: { status: string }) => step.status)).toEqual([
                "skipped", "skipped", "skipped", "skipped", "pass",
            ])
            // Only the infrastructure read and the one anonymous query went out.
            expect(fetchMock).toHaveBeenCalledTimes(2)
        })

        it("never follows a redirect and never prints what the app returned", async () => {
            const file = writeVerifyFile({
                steps: [
                    { name: "home", http: { base: "site", path: "/" } },
                    {
                        name: "value",
                        graphql: { query: "{ me { secret } }" },
                        expect: { json: { "data.me.secret": "expected" } },
                    },
                ],
            })
            mockInfrastructure()
            fetchMock.mockResolvedValueOnce({ status: 302, ok: false, text: async () => "" })
            mockAppResponse(200, { data: { me: { secret: "s3cr3t-value" } } })

            const exitCode = await run([
                "--json", "app", "verify", "--project", "prj_1", "--environment", "env_dev", "--file", file,
            ])

            expect(exitCode).toBe(1)
            expect(fetchMock.mock.calls[1]![1].redirect).toBe("manual")
            expect(fetchMock.mock.calls[2]![1].redirect).toBe("manual")
            const output = stdoutLines.join("") + stderrLines.join("")
            expect(output).toContain("HTTP 302, expected a 2xx")
            expect(output).not.toContain("s3cr3t-value")
        })

        it("test-sessions disable calls the platform's kill switch", async () => {
            mockGraphqlResponse({
                userDidSetTestSessionsEnabled: {
                    environmentId: "env_dev",
                    enabled: false,
                    sourceError: null,
                    personas: [{ name: "member", roles: ["member"], displayName: null }],
                },
            })
            const exitCode = await run(["app", "test-sessions", "disable", "--project", "prj_1"])
            expect(exitCode).toBe(0)
            const body = JSON.parse(fetchMock.mock.calls[0]![1].body)
            expect(body.variables.input).toMatchObject({ projectId: "prj_1", enabled: false })
            expect(stdoutLines.join("") + stderrLines.join("")).toContain("Test sessions are off")
        })

        it("personas reset signs in as each persona on development and asks the app to reset it", async () => {
            const file = writeVerifyFile({ personas: verifyFile.personas, steps: [] })
            mockGraphqlResponse(memberSession)
            mockAppResponse(200, { data: { resetTestPersona: true } })
            fetchMock.mockReset()
            mockGraphqlResponse(memberSession)
            fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ data: { resetTestPersona: true } }) })

            const exitCode = await run([
                "--json", "app", "personas", "reset", "--project", "prj_1", "--file", file, "--persona", "member",
            ])

            expect(exitCode).toBe(0)
            expect(JSON.parse(stdoutLines.join("")).personas).toEqual([{ persona: "member", reset: true }])
            expect(JSON.parse(fetchMock.mock.calls[1]![1].body).query).toBe("mutation { resetTestPersona }")
        })

        it("refuses an invalid file before touching the network", async () => {
            for (const content of [
                { steps: [{ name: "x", as: "ghost", graphql: { query: "{ a }" } }] },
                { steps: [{ name: "x", http: { path: "https://evil.example/" } }] },
                { steps: [{ name: "x", http: { path: "/", method: "POST" } }] },
                { personas: { member: {} }, steps: [{ name: "x", as: "member", http: { base: "site", path: "/" } }] },
                { steps: [{ name: "x" }] },
            ]) {
                const file = writeVerifyFile(content)
                const exitCode = await run(["app", "verify", "--project", "prj_1", "--file", file])
                expect(exitCode).toBe(2)
            }
            expect(fetchMock).not.toHaveBeenCalled()
        })
    })
})

describe("publishDeclineCode", () => {
    const event = (metadata: Record<string, unknown> | null): GqlSetupEvent => ({
        id: "evt_1",
        kind: "SITE_PUBLISHING",
        message: "publishing",
        metadata: metadata === null ? null : JSON.stringify(metadata),
        createdTime: "2026-01-01T00:00:00Z",
    })

    it("reads the decline code but never mistakes a started publish for one", () => {
        // The decline is what stops `setup start` from spinning out the full
        // publish wait when auto-publish is off (mirrors web/iOS publishBlock).
        expect(publishDeclineCode([event({ reasonCode: "AUTO_PUBLISH_OFF" })])).toBe(
            "AUTO_PUBLISH_OFF",
        )
        expect(publishDeclineCode([event({ reason: "no credits" })])).toBe("DECLINED")
        expect(publishDeclineCode([event({ environmentDeployId: "dep_1" })])).toBeUndefined()
        expect(publishDeclineCode([event({ iosBuildId: "bld_1" })])).toBeUndefined()
        expect(publishDeclineCode([event({ mergedBranch: "env/sandbox" })])).toBeUndefined()
        expect(publishDeclineCode([event(null)])).toBeUndefined()
        expect(publishDeclineCode([])).toBeUndefined()
        // Only the latest SITE_PUBLISHING event counts: a decline superseded
        // by a manual publish is history, not state.
        expect(
            publishDeclineCode([
                event({ reasonCode: "AUTO_PUBLISH_OFF" }),
                { ...event({ environmentDeployId: "dep_2" }), id: "evt_2" },
            ]),
        ).toBeUndefined()
    })
})
