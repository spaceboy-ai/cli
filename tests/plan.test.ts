import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { parsePlanYaml } from "../src/commands/plan.js"
import { GqlFoundationPlan } from "../src/operations.js"
import { runCli } from "../src/program.js"

let configDir: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()

function run(args: string[]): Promise<number> {
    return runCli(["node", "repobot", ...args])
}

function mockGraphqlResponse(data: unknown): void {
    fetchMock.mockResolvedValueOnce({
        status: 200,
        headers: new Headers(),
        json: async () => ({ data }),
    })
}

const currentUserData = {
    currentUser: {
        id: "usr_1",
        email: "agent@example.com",
        username: "agent",
        accounts: [],
        currentAccount: {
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
        },
    },
}

function planFixture(overrides: Partial<GqlFoundationPlan>): GqlFoundationPlan {
    return {
        id: "fpl_1",
        projectId: "prj_1",
        name: "Ship reports",
        status: "RUNNING",
        parkedAtStepKey: null,
        createdTime: "2026-08-09T12:00:00Z",
        startedAt: "2026-08-09T12:00:01Z",
        finishedAt: null,
        // ship is non-null in the schema (deferred plan shipping).
        ship: { status: "PENDING", taskId: null, shippedSha: null, parkReason: null },
        steps: [
            {
                id: "fps_1",
                key: "schema",
                label: "Schema",
                prompt: "Add the reports table.",
                after: [],
                failurePolicy: "AUTO_FIX_ONCE",
                status: "RUNNING",
                taskId: "atk_1",
                landedSha: null,
            },
            {
                id: "fps_2",
                key: "api",
                label: "Reports API",
                prompt: "Build the reports endpoints.",
                after: ["schema"],
                failurePolicy: "AUTO_FIX_ONCE",
                status: "PENDING",
                taskId: null,
                landedSha: null,
            },
        ],
        ...overrides,
    }
}

const planYaml = `# Ship the reporting module in two waves.
name: Ship reports
steps:
  - id: schema
    prompt: Add the reports table.
  - id: api
    label: Reports API
    prompt: |
      Build the reports endpoints.
      Cover them with route tests.
    after: [schema]
    failure: park
`

describe("plan YAML parsing", () => {
    it("parses ids, prompts, labels, inline after lists, block prompts, and the park policy", () => {
        const parsed = parsePlanYaml(planYaml)

        expect(parsed.name).toBe("Ship reports")
        expect(parsed.steps).toHaveLength(2)
        expect(parsed.steps[0]).toEqual({
            id: "schema",
            prompt: "Add the reports table.",
            label: undefined,
            after: [],
            failure: undefined,
        })
        expect(parsed.steps[1]!.label).toBe("Reports API")
        expect(parsed.steps[1]!.prompt).toBe(
            "Build the reports endpoints.\nCover them with route tests.",
        )
        expect(parsed.steps[1]!.after).toEqual(["schema"])
        expect(parsed.steps[1]!.failure).toBe("park")
    })

    it("parses block-form after lists and quoted scalars", () => {
        const parsed = parsePlanYaml(
            [
                "steps:",
                "  - id: left",
                '    prompt: "Left half."',
                "  - id: right",
                "    prompt: 'Right half.'",
                "  - id: join",
                "    prompt: Merge halves.",
                "    after:",
                "      - left",
                "      - right",
            ].join("\n"),
        )

        expect(parsed.steps[0]!.prompt).toBe("Left half.")
        expect(parsed.steps[1]!.prompt).toBe("Right half.")
        expect(parsed.steps[2]!.after).toEqual(["left", "right"])
    })

    it("parses the fan-out keys and validates them against each other", () => {
        const parsed = parsePlanYaml(
            [
                "steps:",
                "  - id: survey",
                "    prompt: List the files.",
                "  - id: migrate",
                "    prompt: Migrate {{item}}.",
                "    after: [survey]",
                "    foreach: survey",
                "    path: files",
                "    cap: 10",
            ].join("\n"),
        )
        expect(parsed.steps[1]!.expandFrom).toBe("survey")
        expect(parsed.steps[1]!.expandPath).toBe("files")
        expect(parsed.steps[1]!.expandCap).toBe(10)

        expect(() =>
            parsePlanYaml(
                "steps:\n  - id: a\n    prompt: Do it\n    foreach: b\n",
            ),
        ).toThrow(/must also\s+be in 'after'/)
        expect(() =>
            parsePlanYaml("steps:\n  - id: a\n    prompt: Do it\n    path: files\n"),
        ).toThrow(/only valid with 'foreach'/)
        expect(() =>
            parsePlanYaml(
                "steps:\n  - id: a\n    prompt: Do it\n    after: [b]\n    foreach: b\n    cap: zero\n",
            ),
        ).toThrow(/positive integer/)
        expect(() =>
            parsePlanYaml(
                [
                    "steps:",
                    "  - id: a",
                    "    prompt: Judge it",
                    "    kind: review",
                    "    after: [b]",
                    "    foreach: b",
                ].join("\n"),
            ),
        ).toThrow(/cannot also be a 'foreach' fan-out/)
    })

    it("rejects steps without prompts, unknown keys, and bad failure values loudly", () => {
        expect(() => parsePlanYaml("steps:\n  - id: a\n")).toThrow(/needs a 'prompt'/)
        expect(() => parsePlanYaml("steps:\n  - id: a\n    prompt: Do it\n    retries: 3\n"))
            .toThrow(/Unknown plan step key/)
        expect(() =>
            parsePlanYaml("steps:\n  - id: a\n    prompt: Do it\n    failure: explode\n"),
        ).toThrow(/must be "park"/)
        expect(() => parsePlanYaml("name: Empty\n")).toThrow(/no steps/)
    })
})

describe("spaceboy plan", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "repobot-plan-test-"))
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

    function writePlanFile(): string {
        const path = join(configDir, "plan.yaml")
        writeFileSync(path, planYaml)
        return path
    }

    it("plan run creates + starts from the YAML and renders the settled plan (exit 0 on COMPLETED)", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ createFoundationPlan: planFixture({ status: "DRAFT" }) })
        mockGraphqlResponse({ startFoundationPlan: planFixture({}) })
        // First poll already terminal: no timer games in the test.
        mockGraphqlResponse({
            foundationPlan: planFixture({
                status: "COMPLETED",
                finishedAt: "2026-08-09T13:00:00Z",
                steps: planFixture({}).steps.map((step) => ({
                    ...step,
                    status: "LANDED" as const,
                    taskId: step.key === "schema" ? "atk_1" : "atk_2",
                    landedSha: step.key === "schema" ? "aaa1111beef" : "bbb2222beef",
                })),
            }),
        })

        const exitCode = await run(["plan", "run", writePlanFile(), "--project", "prj_1"])

        expect(exitCode).toBe(0)
        // The create mutation carried the parsed steps, CLI origin, and
        // the park policy mapped onto the schema's enum.
        const createBody = JSON.parse(fetchMock.mock.calls[1]![1].body) as {
            variables: { input: Record<string, unknown> }
        }
        expect(createBody.variables.input["projectId"]).toBe("prj_1")
        expect(createBody.variables.input["origin"]).toBe("CLI")
        const steps = createBody.variables.input["steps"] as Array<Record<string, unknown>>
        expect(steps[0]!["key"]).toBe("schema")
        expect(steps[1]!["after"]).toEqual(["schema"])
        expect(steps[1]!["failurePolicy"]).toBe("PARK_IMMEDIATELY")
        // The rendered table shows each step landed with its merge sha.
        const output = stdoutLines.join("")
        expect(output).toContain("COMPLETED")
        expect(output).toContain("schema")
        expect(output).toContain("LANDED")
        expect(output).toContain("aaa1111")
        // Step transitions streamed to stderr, not stdout.
        expect(stderrLines.join("")).toContain("Step schema: LANDED")
    })

    it("plan run exits non-zero when the plan parks, naming the blocked step", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ createFoundationPlan: planFixture({ status: "DRAFT" }) })
        mockGraphqlResponse({ startFoundationPlan: planFixture({}) })
        mockGraphqlResponse({
            foundationPlan: planFixture({
                status: "PARKED",
                parkedAtStepKey: "schema",
                steps: planFixture({}).steps.map((step) =>
                    step.key === "schema" ? { ...step, status: "PARKED" as const } : step,
                ),
            }),
        })

        const exitCode = await run(["plan", "run", writePlanFile(), "--project", "prj_1"])

        expect(exitCode).toBe(1)
        expect(stdoutLines.join("")).toContain('PARKED (at step "schema")')
        expect(stderrLines.join("")).toContain('parked at step "schema"')
    })

    it("plan show renders the per-step table", async () => {
        mockGraphqlResponse({ foundationPlan: planFixture({}) })

        const exitCode = await run(["plan", "show", "fpl_1"])

        expect(exitCode).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("Ship reports")
        expect(output).toContain("RUNNING")
        expect(output).toContain("api")
        expect(output).toContain("PENDING")
    })

    it("plan run without --project is a usage error before any request", async () => {
        const exitCode = await run(["plan", "run", "plan.yaml"])

        expect(exitCode).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })
})
