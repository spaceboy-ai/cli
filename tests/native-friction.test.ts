import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { freeDevelopmentLine } from "../src/commands/billing.js"
import { authUrlOf } from "../src/commands/deploy.js"
import { runCli } from "../src/program.js"

// What three agents building native iPhone apps hit: where to talk to, the
// free development slot discovered at the first push, JSON that was not only
// JSON, the two default starters, and --org.

let configDir: string
let stdoutLines: string[]
let stderrLines: string[]
let starterNames: Set<string> | undefined
const fetchMock = vi.fn()

// `start` downloads the starter; these tests stop at the folder it would make.
vi.mock("../src/commands/init.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/commands/init.js")>()),
    initProject: async (options: { dir: string }) => ({ dir: options.dir }),
}))

vi.mock("../src/starterTables.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/starterTables.js")>()),
    starterTableNames: () => starterNames,
}))

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphql(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), json: async () => ({ data, errors }) })
}

function sent(index: number): { query: string; variables: { input: Record<string, any> } } {
    return JSON.parse(fetchMock.mock.calls[index]![1].body as string)
}

const account = (id: string, name: string) => ({
    id, name, slug: name.toLowerCase().replace(/\W+/g, "-"), planCode: "FREE", billingStatus: "ACTIVE",
    projectCount: 1, maxProjects: 3, canUseApi: true, paidSiteQuantity: 0, paidAppQuantity: 0,
})
const acme = account("acct_1", "Acme")
const other = account("acct_2", "Other Co")
const currentUser = { currentUser: { id: "usr_1", email: "a@example.com", username: "a", accounts: [acme, other], currentAccount: acme } }
const project = { id: "prj_1", accountId: "acct_1", name: "leap", environmentCount: 0, createdTime: "2026-12-10T00:00:00Z" }

const limitMessage =
    "You already have a free development environment in 2 other organizations (Acme workspace: a; Pool: b); one person can use the free tier in at most 2. Free one of them (`spaceboy undeploy --target development` there), or publish a project to production."

function mockLimitRefusal(): void {
    mockGraphql(undefined, [
        {
            message: limitMessage,
            extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "FREE_DEVELOPMENT_LIMIT", projectId: "prj_1", nextCommand: "spaceboy billing publish --project prj_1" } },
        },
    ])
}

describe("native-app friction fixes", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-native-"))
        process.env["SPACEBOY_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["SPACEBOY_API_KEY"] = "rbk_test_token"
        process.env["SPACEBOY_API_URL"] = "https://api.test/graphql"
        delete process.env["SPACEBOY_ACCOUNT"]
        starterNames = undefined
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
        delete process.env["SPACEBOY_ACCOUNT"]
    })

    describe("where to talk to", () => {
        it("the sign-in address is the GraphQL address with the auth function", () => {
            expect(authUrlOf("https://fn.test/leapdev__graphql__request__api")).toBe("https://fn.test/leapdev__auth__request__api")
            expect(authUrlOf("https://fn.test/other")).toBeNull()
            expect(authUrlOf(null)).toBeNull()
        })
    })

    describe("the free development slot, up front", () => {
        it("projects create warns with the push's own refusal text and the person's options, never a paid command as the next step, and still creates", async () => {
            mockGraphql({ createProject: project })
            mockLimitRefusal()

            expect(await run(["projects", "create", "--name", "leap"])).toBe(0)

            expect(stdoutLines.join("")).toContain("prj_1")
            const warning = stderrLines.join("")
            expect(warning).toContain("would be refused right now")
            expect(warning).toContain(limitMessage)
            expect(warning).toContain("Your person must choose one")
            expect(warning).not.toContain("Next: spaceboy billing publish")
            expect(sent(1).query).toContain("deployAdmissionCheck")
            expect(sent(1).variables.input).toEqual({ projectId: "prj_1", target: "DEVELOPMENT" })
        })

        it("--json stays one JSON value and carries the refusal as developmentDeploy, with the person's options and no next command", async () => {
            mockGraphql({ createProject: project })
            mockLimitRefusal()

            expect(await run(["--json", "projects", "create", "--name", "leap"])).toBe(0)

            const output = JSON.parse(stdoutLines.join(""))
            expect(output.id).toBe("prj_1")
            expect(output.developmentDeploy).toMatchObject({ admitted: false, code: "FREE_DEVELOPMENT_LIMIT", nextCommand: null })
            expect(output.developmentDeploy.message).toContain(limitMessage)
            expect(output.developmentDeploy.options.map((option: { option: string; costsMoney: boolean }) => [option.option, option.costsMoney])).toEqual([
                ["publish", true],
                ["other_organization", false],
            ])
        })

        it("start --json leads with blocked: the reason and the person's options, and no build-commit-push next step", async () => {
            const dir = join(configDir, "blocked-app")
            mockGraphql({ currentUser: currentUser.currentUser })
            mockGraphql({ createProject: project })
            mockGraphql(undefined, [
                {
                    message: limitMessage,
                    extensions: {
                        code: "FAILED_PRECONDITION",
                        usageBilling: { code: "FREE_DEVELOPMENT_LIMIT", projectId: "prj_1", blockingProjectId: "prj_other", amountUsd: 10, nextCommand: "spaceboy billing publish --project prj_1" },
                    },
                },
            ])

            expect(await run(["--json", "start", "--name", "leap", "--dir", dir])).toBe(0)

            const raw = stdoutLines.join("")
            const output = JSON.parse(raw)
            expect(Object.keys(output)[0]).toBe("blocked")
            expect(output.blocked).toMatchObject({ reason: "FREE_DEVELOPMENT_LIMIT", decidedBy: "person" })
            expect(output.blocked.ask).toMatch(/^Stop before building/)
            expect(output.blocked.options.map((option: { option: string }) => option.option)).toEqual(["publish", "free_development_environment", "other_organization"])
            expect(output.blocked.options[1]).toMatchObject({ command: "spaceboy undeploy --project prj_other --target development", deletesData: true, costsMoney: false })
            expect(output.next).toMatch(/^Stop before building/)
            expect(output.next).not.toMatch(/^Read AGENTS\.md/)
            expect(output.next).not.toContain("billing publish")
        })

        it("says nothing when the deploy would be admitted, or when the answer is not a refusal", async () => {
            mockGraphql({ createProject: project })
            mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
            expect(await run(["--json", "projects", "create", "--name", "leap"])).toBe(0)
            expect(JSON.parse(stdoutLines.join(""))).toEqual(project)
            expect(stderrLines.join("")).not.toContain("refused")

            stdoutLines.length = 0
            mockGraphql({ createProject: project })
            mockGraphql(undefined, [{ message: "The project's repository is not ready yet.", extensions: { code: "FAILED_PRECONDITION" } }])
            expect(await run(["--json", "projects", "create", "--name", "leap"])).toBe(0)
            expect(JSON.parse(stdoutLines.join(""))).toEqual(project)
        })

        it("billing show reports what the push computes, and names who holds the slot", () => {
            const base = { freeDevelopmentEnvironmentsInUse: [] as Array<{ projectId: string; projectName: string; asleepSince: string | null }> }
            // The case the agents hit: this organization is free, but the person already uses 2 elsewhere.
            const refused = freeDevelopmentLine({
                ...base,
                freeDevelopmentAvailable: false,
                freeDevelopmentOrganizationsPerPerson: 2,
                freeDevelopmentInOtherOrganizations: [
                    { accountId: "acct_9", organizationName: "Acme workspace", projectId: "prj_a", projectName: "a" },
                    { accountId: "acct_8", organizationName: "Pool", projectId: "prj_b", projectName: "b" },
                ],
            })
            expect(refused).toContain("not available")
            expect(refused).toContain("at most 2 organizations")
            expect(refused).toContain("Acme workspace: a (prj_a); Pool: b (prj_b)")

            const held = freeDevelopmentLine({
                freeDevelopmentEnvironmentsInUse: [{ projectId: "prj_h", projectName: "holder", asleepSince: null }],
                freeDevelopmentAvailable: false,
                freeDevelopmentOrganizationsPerPerson: 2,
                freeDevelopmentInOtherOrganizations: [],
            })
            expect(held).toContain("not available (in use by holder (prj_h))")

            expect(freeDevelopmentLine({ ...base, freeDevelopmentAvailable: true, freeDevelopmentOrganizationsPerPerson: 2, freeDevelopmentInOtherOrganizations: [] })).toBe(
                "Free development environment: available",
            )
            // An older server: the old per-organization line.
            expect(freeDevelopmentLine(base)).toBe("Free development environment: available")
        })
    })

    describe("one starter, and --org", () => {
        it("projects create and start default to the same full-stack starter; blank is asked for", async () => {
            mockGraphql({ createProject: project })
            mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
            await run(["projects", "create", "--name", "leap"])
            expect(sent(0).variables.input.fields).toEqual({ name: "leap", templateKey: "repobot-auth" })

            fetchMock.mockReset()
            mockGraphql({ createProject: project })
            mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
            await run(["projects", "create", "--name", "leap", "--template", "blank"])
            expect(sent(0).variables.input.fields).toEqual({ name: "leap", templateKey: "repobot-placeholder" })

            stdoutLines.length = 0
            await run(["projects", "create", "--help"])
            await run(["start", "--help"])
            const help = stdoutLines.join("").replace(/\s+/g, " ")
            expect(help).toContain("default: full-stack")
            expect(help).toContain('(default: "full-stack")')
        })

        it("--org takes a name or an id, for this command only", async () => {
            mockGraphql(currentUser)
            mockGraphql({ projects: { nodes: [] } })
            expect(await run(["--json", "projects", "list", "--org", "other co"])).toBe(0)
            expect(fetchMock.mock.calls[1]![1].headers["x-repobot-account"]).toBe("acct_2")

            fetchMock.mockReset()
            delete process.env["SPACEBOY_ACCOUNT"]
            mockGraphql(currentUser)
            mockGraphql({ createProject: { ...project, accountId: "acct_2" } })
            mockGraphql({ deployAdmissionCheck: { admitted: true, mainHeadSha: null } })
            expect(await run(["--json", "projects", "create", "--name", "leap", "--org", "acct_2"])).toBe(0)
            expect(fetchMock.mock.calls[1]![1].headers["x-repobot-account"]).toBe("acct_2")
        })

        it("--org names the organizations you have when it matches none", async () => {
            mockGraphql(currentUser)
            expect(await run(["--json", "projects", "list", "--org", "nope"])).toBe(2)
            expect(stdoutLines.join("")).toContain("Acme (acct_1), Other Co (acct_2)")
        })
    })

    describe("--json prints JSON and nothing else on stdout", () => {
        const schema = {
            environmentSqlSchema: [
                { name: "todo", rowEstimate: 3, columns: [{ name: "id", dataType: "text", isNullable: false, isPrimaryKey: true }] },
                { name: "users", rowEstimate: 1, columns: [{ name: "id", dataType: "text", isNullable: false, isPrimaryKey: true }] },
            ],
        }
        const commands: Array<{ name: string; args: string[]; mocks: unknown[]; setup?: () => void }> = [
            { name: "db tables (outside a checkout: all listed, note on stderr)", args: ["db", "tables", "--environment", "env_1"], mocks: [schema] },
            { name: "db tables (starter tables hidden, note on stderr)", args: ["db", "tables", "--environment", "env_1"], mocks: [schema], setup: () => (starterNames = new Set(["users"])) },
            { name: "db tables --all", args: ["db", "tables", "--all", "--environment", "env_1"], mocks: [schema] },
            { name: "db tables with nothing of your own", args: ["db", "tables", "--environment", "env_1"], mocks: [{ environmentSqlSchema: [] }], setup: () => (starterNames = new Set()) },
            { name: "projects list", args: ["projects", "list"], mocks: [{ projects: { nodes: [project] } }] },
            { name: "orgs list", args: ["orgs", "list"], mocks: [currentUser] },
        ]
        for (const command of commands) {
            it(command.name, async () => {
                command.setup?.()
                for (const data of command.mocks) {
                    mockGraphql(data)
                }
                expect(await run(["--json", ...command.args])).toBe(0)
                const out = stdoutLines.join("")
                expect(() => JSON.parse(out), out).not.toThrow()
            })
        }

        it("the note about hidden starter tables goes to stderr", async () => {
            starterNames = new Set(["users"])
            mockGraphql(schema)
            expect(await run(["--json", "db", "tables", "--environment", "env_1"])).toBe(0)
            expect(JSON.parse(stdoutLines.join(""))).toHaveLength(1)
            expect(stderrLines.join("")).toContain("1 starter (kernel) table(s) hidden")
            expect(stdoutLines.join("")).not.toContain("hidden")
        })
    })
})
