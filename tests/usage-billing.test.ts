import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { SCALE_TO_ZERO_NOTE } from "../src/commands/deploy.js"
import { runCli } from "../src/program.js"

let configDir: string
let stdoutLines: string[]
let stderrLines: string[]
const fetchMock = vi.fn()

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

function mockGraphqlResponse(data: unknown, errors?: Array<{ message: string; extensions?: object }>): void {
    fetchMock.mockResolvedValueOnce({
        status: 200,
        headers: new Headers(),
        json: async () => ({ data, errors }),
    })
}

function lastVariables(): Record<string, unknown> {
    return JSON.parse(fetchMock.mock.calls.at(-1)![1].body).variables
}

/** The variables of the last request whose query mentions `field`. */
function variablesOf(field: string): Record<string, unknown> {
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(call[1].body) as { query: string; variables: Record<string, unknown> })
    return bodies.filter((body) => body.query.includes(field)).at(-1)!.variables
}

const account = {
    id: "acct_1",
    name: "Acme",
    slug: "acme",
    planCode: "FREE",
    billingStatus: "NONE",
    projectCount: 2,
    maxProjects: 1000,
    canUseApi: true,
    paidSiteQuantity: 0,
    paidAppQuantity: 0,
}
const currentUserData = {
    currentUser: { id: "usr_1", email: "agent@example.com", username: "agent", accounts: [account], currentAccount: account },
}

const deployRow = {
    id: "edp_1",
    projectId: "prj_1",
    environmentId: "env_1",
    environmentName: "Production",
    environmentMode: "PRODUCTION",
    status: "QUEUED",
    stage: null,
    resultUrl: null,
    failureReason: null,
    createdTime: "2026-11-25T00:00:00Z",
    finishedAt: null,
}

const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_a1"
/**
 * Stand-ins for the server's configured price (UsageBillingConfig.ts): the
 * CLI never assumes a figure, it prints what the server sends, so any value
 * works here; this is the only place one is written.
 */
const P = 10
const P2 = 2 * P
const price = { amount: P, currency: "usd", interval: "month" }

function project(state: "OK" | "WARNING" | "OVER", computePercent: number, capacity = 0): object {
    return {
        projectId: "prj_1",
        projectName: "notes",
        publishedTime: "2026-11-20T00:00:00Z",
        capacity,
        capacityRemovedAtPeriodEnd: 0,
        monthlyPrice: { ...price, amount: P * (1 + capacity) },
        usageState: state,
        overLimitSince: state === "OVER" ? "2026-11-24T06:00:00Z" : null,
        pausedTime: null,
        usage: [
            { key: "DB_STORAGE", label: "Database", unit: "GB", used: 0.4, included: 1, percent: 40 },
            { key: "COMPUTE", label: "Backend time", unit: "hours a month", used: computePercent / 2, included: 50, percent: computePercent },
        ],
        addCapacityCommand: `spaceboy billing capacity add --project prj_1 --confirm-charge ${P}`,
    }
}

function usageBilling(projects: object[]): object {
    return {
        model: "USAGE",
        status: "ACTIVE",
        canManageBilling: true,
        priceSentence: `$${P} a month per published project. Need more room? Add capacity for $${P} a month.`,
        includedSentence: "1 GB database, 4 GB file storage, 50 hours a month of backend time, 5 GB a month of data transfer",
        hasPaymentMethod: true,
        periodStart: "2026-11-20T00:00:00Z",
        periodEnd: "2026-12-20T00:00:00Z",
        projectPrice: price,
        capacityPrice: price,
        includedPerProject: [{ key: "DB_STORAGE", label: "Database", unit: "GB", amount: 1 }],
        monthlyTotal: { ...price, amount: P },
        nextInvoice: { date: "2026-12-20T00:00:00Z", amount: P, currency: "usd" },
        invoices: [],
        publishedProjects: projects,
        autoCapacityMax: 0,
        paymentFailedTime: null,
        paymentGraceEndsTime: null,
        freeDevelopmentEnvironments: 1,
        freeDevelopmentEnvironmentsInUse: [],
        actions: {
            billingPageUrl: "https://spaceboy.ai/organization/billing?org=acme",
            publishCommand: `spaceboy billing publish --project <projectId> --confirm-charge ${P}`,
            addCapacityCommand: `spaceboy billing capacity add --project <projectId> --confirm-charge ${P}`,
        },
    }
}

/** What the server's release pipeline answers for an unpublished project. */
function mockReleaseRefusal(): void {
    // A production deploy first reads the checks on main (no CI run here).
    mockGraphqlResponse({ cicdHealth: { projectId: "prj_1", overall: "NO_DATA", generatedAt: "x", groups: [] } })
    mockGraphqlResponse(undefined, [
        {
            message: "This project is not published yet.",
            extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "NOT_PUBLISHED", projectId: "prj_1" } },
        },
    ])
}

function mockPaymentRequired(): void {
    mockGraphqlResponse(undefined, [
        {
            message: `Publishing this project costs $${P} a month. A person adds a card once at this checkout link; nothing is charged before that: ${checkoutUrl}`,
            extensions: {
                code: "FAILED_PRECONDITION",
                usageBilling: {
                    code: "PAYMENT_REQUIRED",
                    projectId: "prj_1",
                    amountUsd: P,
                    interval: "month",
                    checkoutUrl,
                    nextCommand: "spaceboy billing publish --project prj_1 --wait",
                },
            },
        },
    ])
}

describe("billing from the CLI", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-cli-billing-"))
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

    it("a first production publish exits 4 with PAYMENT_REQUIRED, the price and the checkout link for the person", async () => {
        mockReleaseRefusal()
        mockPaymentRequired()

        // CI opts out of the (default) payment wait.
        const exitCode = await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--no-wait-for-payment"])

        expect(exitCode).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("PAYMENT_REQUIRED")
        expect(output.error.action).toEqual({ kind: "open_url", value: checkoutUrl })
        expect(output.error.details.usageBilling).toMatchObject({ amountUsd: P, interval: "month", checkoutUrl })
        expect(output.error.message).toContain(`Publishing this project costs $${P} a month.`)
        expect(output.error.message).toContain("spaceboy billing wait --project prj_1")
        // The link (also at the end of the server's message, for older CLIs) appears once.
        expect(output.error.message.split(checkoutUrl)).toHaveLength(2)
    })

    it("states the price and charges nothing without --confirm-charge; sends it when given", async () => {
        mockReleaseRefusal()
        mockGraphqlResponse(undefined, [
            {
                message: `Publishing this project adds $${P} a month to the card on file (prorated for the rest of this month). Nothing was charged. Re-run with --confirm-charge ${P} to publish.`,
                extensions: {
                    code: "FAILED_PRECONDITION",
                    usageBilling: { code: "CHARGE_CONFIRMATION_REQUIRED", projectId: "prj_1", amountUsd: P, interval: "month", nextCommand: `--confirm-charge ${P}` },
                },
            },
        ])
        expect(await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("CHARGE_CONFIRMATION_REQUIRED")
        expect(output.error.action).toEqual({ kind: "run_command", value: `--confirm-charge ${P}` })

        stdoutLines = []
        mockReleaseRefusal()
        mockGraphqlResponse({ userDidRequestEnvironmentDeploy: deployRow })
        const confirmed = await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--confirm-charge", String(P)])
        expect(confirmed).toBe(0)
        const deployBody = JSON.parse(fetchMock.mock.calls[5]![1].body)
        expect(deployBody.variables.input.confirmChargeUsd).toBe(P)
    })

    it("a change still being confirmed with Stripe exits 4 with BILLING_PENDING and never says nothing was charged", async () => {
        mockReleaseRefusal()
        mockGraphqlResponse(undefined, [
            {
                message: "A billing change for this organization is still being confirmed with Stripe. It resolves by itself within minutes, and nothing is charged twice; check `spaceboy billing show`, then try again.",
                extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "BILLING_PENDING", projectId: "prj_1", nextCommand: "spaceboy billing show" } },
            },
        ])
        expect(await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--confirm-charge", String(P)])).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("BILLING_PENDING")
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy billing show" })
        expect(output.error.message).not.toMatch(/nothing was charged/i)
    })

    it("rejects a malformed --confirm-charge before calling the API", async () => {
        expect(await run(["deploy", "--project", "prj_1", "--target", "production", "--confirm-charge", "twenty"])).toBe(2)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("--wait-for-payment prints the checkout link, waits for checkout, then continues the deploy (NDJSON)", async () => {
        vi.stubGlobal("setTimeout", (callback: () => void) => {
            callback()
            return 0
        })
        const paymentStatus = (state: string): object => ({
            projectPaymentStatus: { projectId: "prj_1", projectName: "Shop", organizationId: "acct_1", organizationName: "Acme", state, coveredBy: state === "PAID" ? "PUBLICATION" : "NONE", monthlyPriceUsd: state === "PAID" ? P : null, renewsOn: state === "PAID" ? "2026-12-29" : null, checkoutUrl: null, checkoutExpiresAt: null, detail: state },
        })
        mockReleaseRefusal()
        mockPaymentRequired()
        mockGraphqlResponse(paymentStatus("AWAITING_CHECKOUT")) // named in the announcement
        mockGraphqlResponse(paymentStatus("AWAITING_CHECKOUT"))
        mockGraphqlResponse(paymentStatus("PAID"))
        mockGraphqlResponse({ userDidRequestEnvironmentDeploy: deployRow })

        // Waiting is the default; the flag is kept for older scripts.
        const exitCode = await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--wait-for-payment"])

        expect(exitCode).toBe(0)
        const events = stdoutLines.join("").trim().split("\n").map((line) => JSON.parse(line))
        expect(events.map((event) => event.event).filter((event) => event !== "waiting")).toEqual(["payment_required", "paid", "deployed"])
        expect(events.find((event) => event.event === "paid")).toMatchObject({ projectName: "Shop", organizationName: "Acme", monthlyUsd: P, renewsOn: "2026-12-29" })
        expect(events[0]).toMatchObject({ checkoutUrl, amountUsd: P, interval: "month", projectId: "prj_1" })
        expect(events[2].deploy.id).toBe("edp_1")
    })

    it("a production deploy of a project over its room says so, with the command and price that add more", async () => {
        mockReleaseRefusal()
        mockGraphqlResponse({ userDidRequestEnvironmentDeploy: deployRow })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageBilling: usageBilling([project("OVER", 130)]) })

        expect(await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.room.state).toBe("OVER")
        expect(output.room.addCapacityCommand).toBe(`spaceboy billing capacity add --project prj_1 --confirm-charge ${P}`)
        expect(output.room.capacityPrice).toEqual(price)
        expect(output.room.message).toContain("130% of its included backend time")
        expect(output.room.message).toContain("It keeps running.")
        expect(output.room.message).not.toMatch(/one server|limited/i)
        // Scale to zero is stated with every production deploy on this model.
        expect(output.scaling).toEqual({ minInstances: 0, note: SCALE_TO_ZERO_NOTE })
    })

    it("a production deploy tells a person that backends scale to zero when idle", async () => {
        mockReleaseRefusal()
        mockGraphqlResponse({ userDidRequestEnvironmentDeploy: { ...deployRow, status: "SUCCEEDED" } })
        mockGraphqlResponse({ environmentInfrastructure: null })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageBilling: usageBilling([project("OK", 3)]) })
        await run(["deploy", "--project", "prj_1", "--target", "production", "--no-wait"])
        expect(stderrLines.join("") + stdoutLines.join("")).toContain("scale to zero when idle")
    })

    it("billing publish returns the checkout link the first time, publishes with a confirmed charge after, and says when nothing was bought", async () => {
        mockGraphqlResponse({ projectDeployShape: { capabilities: [] } }) // the Stripe-note lookup runs first
        mockGraphqlResponse({ publishProject: { published: false, alreadyPublished: false, checkoutUrl, billing: usageBilling([]) } })
        expect(await run(["--json", "billing", "publish", "--project", "prj_1"])).toBe(0)
        expect(JSON.parse(stdoutLines.join(""))).toEqual({ published: false, projectId: "prj_1", amountUsd: P, currency: "usd", interval: "month", renews: "monthly until cancelled", checkoutUrl })

        stdoutLines = []
        mockGraphqlResponse({ projectDeployShape: { capabilities: [] } }) // the Stripe-note lookup runs first
        mockGraphqlResponse({ publishProject: { published: true, alreadyPublished: false, checkoutUrl: null, billing: usageBilling([project("OK", 3)]) } })
        expect(await run(["--json", "billing", "publish", "--project", "prj_1", "--confirm-charge", String(P)])).toBe(0)
        expect(variablesOf("publishProject")).toEqual({ input: { projectId: "prj_1", confirmChargeUsd: P } })
        expect(JSON.parse(stdoutLines.join(""))).toEqual({ published: true, alreadyPublished: false, projectId: "prj_1" })

        stdoutLines = []
        mockGraphqlResponse({ projectDeployShape: { capabilities: [] } }) // the Stripe-note lookup runs first
        mockGraphqlResponse({ publishProject: { published: true, alreadyPublished: true, checkoutUrl: null, billing: usageBilling([project("OK", 3)]) } })
        expect(await run(["billing", "publish", "--project", "prj_1"])).toBe(0)
        const said = stdoutLines.join("") + stderrLines.join("")
        expect(said).toContain("Already published; nothing was bought or charged")
        expect(said).not.toContain("Published:")
    })

    it("billing publish --confirm-charge from a key: prints the one approval link for the person, waits, then repeats the same publish with the approval", async () => {
        const approval = {
            code: "PERSON_APPROVAL_REQUIRED",
            approvalUrl: "https://spaceboy.test/cli/login?code=CHRG-WXYZ",
            approvalToken: "rbd_charge_secret",
            userCode: "CHRG-WXYZ",
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            pollIntervalSeconds: 1,
            action: "CHARGE_PUBLISH",
            title: `Publish project notes (prj_1) for $${P} a month`,
            details: [`Charged to the organization's card on file: $${P} a month.`],
        }
        mockGraphqlResponse({ projectDeployShape: { capabilities: [] } }) // the Stripe-note lookup runs first
        mockGraphqlResponse(null, [{ message: "A person must approve this.", extensions: { code: "FAILED_PRECONDITION", personApproval: approval } }])
        mockGraphqlResponse({ pollCliLogin: { status: "PENDING", token: null, email: null, accountId: null, accountName: null } })
        mockGraphqlResponse({ pollCliLogin: { status: "APPROVED", token: null, email: null, accountId: null, accountName: null } })
        mockGraphqlResponse({ publishProject: { published: true, alreadyPublished: false, checkoutUrl: null, billing: usageBilling([project("OK", 3)]) } })

        expect(await run(["--json", "billing", "publish", "--project", "prj_1", "--confirm-charge", String(P)])).toBe(0)

        const bodies = fetchMock.mock.calls.map((call) => JSON.parse(call[1].body) as { query: string; variables: Record<string, unknown> })
        const publishes = fetchMock.mock.calls.filter((call) => String(JSON.parse(call[1].body).query).includes("publishProject"))
        expect(publishes).toHaveLength(2)
        expect((publishes[0]![1].headers as Record<string, string>)["x-spaceboy-approval-token"]).toBeUndefined()
        expect((publishes[1]![1].headers as Record<string, string>)["x-spaceboy-approval-token"]).toBe("rbd_charge_secret")
        expect(JSON.parse(publishes[1]![1].body).variables).toEqual(JSON.parse(publishes[0]![1].body).variables)
        expect(bodies.filter((body) => body.query.includes("pollCliLogin"))).toHaveLength(2)
        const stderr = stderrLines.join("")
        expect(stderr).toContain("A person must approve this: Publish project notes (prj_1)")
        expect(stderr).toContain("https://spaceboy.test/cli/login?code=CHRG-WXYZ")
        expect(stderr).toContain('"state":"WAITING_FOR_PERSON"')
        expect(stderr).not.toContain("rbd_charge_secret")
        expect(JSON.parse(stdoutLines.join(""))).toMatchObject({ published: true, projectId: "prj_1" })
    }, 15_000)

    it("billing publish of a payments app with no Stripe key for production says so, with the connect command", async () => {
        mockGraphqlResponse({ projectDeployShape: { capabilities: ["AUTH", "DATABASE", "PAYMENTS"] } })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ integrationConnections: [], integrationBindings: [] })
        mockGraphqlResponse({ publishProject: { published: true, alreadyPublished: false, checkoutUrl: null, billing: usageBilling([project("OK", 3)]) } })
        expect(await run(["--json", "billing", "publish", "--project", "prj_1", "--confirm-charge", String(P)])).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.published).toBe(true)
        expect(output.stripe.connected).toBe(false)
        expect(output.stripe.next).toBe("spaceboy integrations stripe connect --project prj_1")
        // Said before anything is bought: the lookup precedes the publish call.
        const queries = fetchMock.mock.calls.map((call) => String(JSON.parse(call[1].body).query))
        expect(queries.findIndex((query) => query.includes("projectDeployShape"))).toBeLessThan(
            queries.findIndex((query) => query.includes("publishProject")),
        )

        stdoutLines = []
        stderrLines = []
        mockGraphqlResponse({ projectDeployShape: { capabilities: ["PAYMENTS"] } })
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            integrationConnections: [{ id: "icn_s", provider: "STRIPE", label: "Acme", status: "CONNECTED", detail: "Key ending in 4242", failureReason: null, verifiedAt: null, createdTime: "2026-11-25T10:00:00Z", stripeLivemode: true }],
            integrationBindings: [{ id: "ibd_1", provider: "STRIPE", projectId: null, posture: null, connectionId: "icn_s" }],
        })
        mockGraphqlResponse({ publishProject: { published: true, alreadyPublished: false, checkoutUrl: null, billing: usageBilling([project("OK", 3)]) } })
        expect(await run(["billing", "publish", "--project", "prj_1", "--confirm-charge", String(P)])).toBe(0)
        expect(stdoutLines.join("") + stderrLines.join("")).not.toContain("Stripe")
    })

    it("works against an older server that does not know alreadyPublished: sent again without it", async () => {
        mockGraphqlResponse({ projectDeployShape: { capabilities: [] } }) // the Stripe-note lookup runs first
        mockGraphqlResponse(undefined, [{ message: 'Cannot query field "alreadyPublished" on type "PublishProjectPayload".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }])
        mockGraphqlResponse({ publishProject: { published: true, checkoutUrl: null, billing: usageBilling([project("OK", 3)]) } })
        expect(await run(["--json", "billing", "publish", "--project", "prj_1", "--confirm-charge", String(P)])).toBe(0)
        const retried = JSON.parse(fetchMock.mock.calls[2]![1].body) as { query: string }
        expect(retried.query).not.toContain("alreadyPublished")
        expect(JSON.parse(stdoutLines.join(""))).toEqual({ published: true, alreadyPublished: false, projectId: "prj_1" })
    })

    it("does not retry for an unknown field the CLI cannot do without", async () => {
        mockGraphqlResponse({ projectDeployShape: { capabilities: [] } }) // the Stripe-note lookup runs first
        mockGraphqlResponse(undefined, [{ message: 'Cannot query field "checkoutUrl" on type "PublishProjectPayload".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }])
        expect(await run(["--json", "billing", "publish", "--project", "prj_1"])).not.toBe(0)
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("billing capacity add sends the confirmed total and reports the project's new monthly price", async () => {
        mockGraphqlResponse({ addProjectCapacity: usageBilling([project("OK", 65, 1)]) })
        expect(await run(["--json", "billing", "capacity", "add", "--project", "prj_1", "--confirm-charge", String(P)])).toBe(0)
        expect(lastVariables()).toEqual({ input: { projectId: "prj_1", count: 1, confirmChargeUsd: P } })
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.project.capacity).toBe(1)
        expect(output.project.monthlyPrice.amount).toBe(P2)
    })

    it("billing capacity remove passes a refusal through with its code", async () => {
        mockGraphqlResponse(undefined, [
            {
                message: "This project uses more than would remain (Backend time: 75 of 50 hours a month). Reduce usage first, or keep the capacity.",
                extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "CAPACITY_IN_USE", projectId: "prj_1" } },
            },
        ])
        expect(await run(["--json", "billing", "capacity", "remove", "--project", "prj_1"])).toBe(4)
        expect(JSON.parse(stdoutLines.join("")).error.code).toBe("CAPACITY_IN_USE")
    })

    it("a publish refused while the subscription is set to end exits 4 with the billing page for an owner or admin (not a command an agent cannot run)", async () => {
        const billingPage = "https://spaceboy.ai/console/billing?org=acme"
        mockGraphqlResponse({ projectDeployShape: { capabilities: [] } }) // the Stripe-note lookup runs first
        mockGraphqlResponse(undefined, [
            {
                message: `The organization's subscription ends on 2026-12-20, so you cannot publish a new project now: it would be charged for a period that is ending. Ask an owner or admin to resume the subscription, signed in: Resume on the billing page (${billingPage}), or "Don't cancel subscription" in the card portal. Then try again. Nothing was charged.`,
                extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "CANCELLATION_SCHEDULED", projectId: "prj_1", billingPageUrl: billingPage } },
            },
        ])
        expect(await run(["--json", "billing", "publish", "--project", "prj_1", "--confirm-charge", String(P)])).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("CANCELLATION_SCHEDULED")
        expect(output.error.action).toEqual({ kind: "open_url", value: billingPage })
        expect(output.error.message).not.toContain("spaceboy billing resume")
    })

    it("billing show says the price in one sentence and how much room each project uses", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({
            usageSummary: {
                creditBalanceUsd: 0,
                planCreditBalanceUsd: 2,
                minimumTopUpUsd: 10,
                maximumTopUpUsd: 1000,
                autoTopUpEnabled: false,
                hasSavedPaymentMethod: false,
                autoTopUpFailed: false,
                autoTopUpThresholdUsd: 5,
                autoTopUpAmountUsd: 20,
                recentEntries: [],
            },
        })
        mockGraphqlResponse({ usageBilling: usageBilling([project("WARNING", 85)]) })
        // Only paid-in credit funds builds: the $2.00 granted here funds none.
        mockGraphqlResponse({ usageSummary: { buildCreditsUsd: 0 } })

        expect(await run(["billing", "show"])).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("Credits for iOS and Android app builds: $0.00 available (paid-in credit only)")
        expect(output).toContain("Granted credit: $2.00. It pays for agent time and other usage, not app builds.")
        expect(output).not.toContain("$2.00 available")
        expect(output).toContain(`$${P} a month per published project. Need more room? Add capacity for $${P} a month.`)
        expect(output).toContain("85% of included backend time")
        expect(output).toContain("nearing its included room")
        expect(output).toContain(`spaceboy billing capacity add --project prj_1 --confirm-charge ${P}`)
        expect(output).toContain("Card and invoices: `spaceboy billing manage`")
        expect(output).not.toMatch(/Premium|slot|Enterprise|\$12|OFFERING|agent-time|building agent/i)
        expect(output).toContain("Credits for iOS and Android app builds")
        // A read never opens the card portal.
        expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("createBillingPortalSession")
    })

    it("billing show --json carries the build-fundable amount, and an older server still gets an honest line", async () => {
        const summary = { usageSummary: { creditBalanceUsd: 12, planCreditBalanceUsd: 2, recentEntries: [] } }
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse(summary)
        mockGraphqlResponse({ usageBilling: usageBilling([project("WARNING", 10)]) })
        mockGraphqlResponse({ usageSummary: { buildCreditsUsd: 10 } })
        expect(await run(["--json", "billing", "show"])).toBe(0)
        expect(JSON.parse(stdoutLines.join("")).usage.buildCreditsUsd).toBe(10)

        stdoutLines.length = 0
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse(summary)
        mockGraphqlResponse({ usageBilling: usageBilling([project("WARNING", 10)]) })
        mockGraphqlResponse(undefined, [{ message: 'Cannot query field "buildCreditsUsd" on type "UsageSummary".' }])
        expect(await run(["billing", "show"])).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain("only paid-in credit pays for iOS and Android app builds")
        expect(output).not.toContain("Credits for iOS and Android app builds")
    })

    it("billing show says a staff-exempt project is exempt from included-room limits until a date, not over its room", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0, recentEntries: [] } })
        mockGraphqlResponse({ usageBilling: usageBilling([{ ...project("OVER", 120), includedRoomExemptUntil: "2027-06-30T00:00:00Z" }]) })
        expect(await run(["billing", "show"])).toBe(0)
        const output = stdoutLines.join("")
        // The exact (exclusive) end in UTC, not a bare date that reads as "through the 30th".
        expect(output).toContain("exempt from included-room limits until 2027-06-30 00:00 UTC (set by platform staff)")
        expect(output).not.toContain("over its included room")
        expect(output).not.toContain("add capacity with")
    })

    it("billing show states the month's deploy minutes and that tests run with the customer's own agent or CI; an older server without them is asked again without the field", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0, recentEntries: [] } })
        const sentence = "40 of 300 included deploy minutes used this month; they reset on 2026-12-01."
        mockGraphqlResponse({
            usageBilling: {
                ...usageBilling([]),
                deployMinutes: { used: 40, included: 300, resetsTime: "2026-12-01T00:00:00Z", exhausted: false, sentence },
                agentChargeCeilingUsd: 100,
                agentChargeCeilingIsDefault: true,
                agentChargesLast30DaysUsd: 30,
            },
        })
        expect(await run(["billing", "show"])).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain(`Deploy minutes: ${sentence}`)
        expect(output).toContain("Spaceboy builds and deploys your project. Run your tests with your own agent or CI before you publish.")
        expect(output).not.toMatch(/build minutes|CI runs|automated checks/i)
        expect(output).toContain("Agent charges (API keys, this CLI included): up to $100 of new monthly charges per 30 days (the default); $30.00 used in the last 30 days. An owner changes this in the console: Billing > Agent charges.")

        stdoutLines = []
        fetchMock.mockReset()
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0, recentEntries: [] } })
        mockGraphqlResponse(undefined, [{ message: 'Cannot query field "deployMinutes" on type "UsageBilling".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }])
        mockGraphqlResponse({ usageBilling: usageBilling([]) })
        expect(await run(["billing", "show"])).toBe(0)
        // The last usageBilling request (a coverage read may follow it).
        const retried = fetchMock.mock.calls.map((call) => JSON.parse(call[1].body) as { query: string }).filter((body) => body.query.includes("CliUsageBilling")).at(-1)!
        expect(retried.query).not.toMatch(/deployMinutes|resetsTime/)
        expect(retried.query).toContain("actions { billingPageUrl publishCommand addCapacityCommand }")
        expect(stdoutLines.join("")).not.toContain("Deploy minutes:")
    })

    it("a charge Stripe took that could not be completed is reported as refunded (exit 4, code CHARGE_REFUNDED, next command)", async () => {
        mockReleaseRefusal()
        mockGraphqlResponse(undefined, [
            {
                message: "Stripe accepted the charge, but the change could not be completed here (the project changed meanwhile), so the charge was refunded to the card. Check `spaceboy billing show`, then try again.",
                extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "CHARGE_REFUNDED", projectId: "prj_1", nextCommand: "spaceboy billing show" } },
            },
        ])
        expect(await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--confirm-charge", String(P)])).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("CHARGE_REFUNDED")
        expect(output.error.action).toEqual({ kind: "run_command", value: "spaceboy billing show" })
        expect(output.error.message).toMatch(/refunded to the card/)
    })

    it("a deploy refused for used deploy minutes exits 4 with the reset date and the way to raise the limit", async () => {
        mockReleaseRefusal()
        mockGraphqlResponse(undefined, [
            {
                message: "This month's included deploy minutes are used (300 of 300); deploys are refused until they reset on 2026-12-01. Publishing a project (`spaceboy billing publish`) or adding capacity raises the limit. Nothing is charged.",
                extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "DEPLOY_MINUTES_USED", projectId: "prj_1", nextCommand: "spaceboy billing show" } },
            },
        ])
        expect(await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("DEPLOY_MINUTES_USED")
        expect(output.error.message).toMatch(/reset on 2026-12-01/)
    })

    it("billing show says plainly when the subscription ends: $0 going forward, no next invoice, how to resume; and lists both saved cards", async () => {
        const notice =
            "Your subscription ends on 2026-12-20. Until then your published projects stay online; on that date they go offline (their data is kept: nothing is deleted, and publishing again brings them back). To keep them, resume before then: `spaceboy billing resume`, or Resume on the billing page."
        const ending = {
            ...usageBilling([project("OK", 3)]),
            nextInvoice: null,
            cancelsAt: "2026-12-20T00:00:00Z",
            cancellationNotice: notice,
            monthlyTotalGoingForward: { ...price, amount: 0 },
            savedCards: [
                { purpose: "PUBLISHED_PROJECTS", brand: "visa", last4: "4242", expMonth: 12, expYear: 2034, paysFor: "published projects and capacity (the monthly subscription)", howToReplace: "in the card portal: `spaceboy billing manage`, or Billing in the console" },
                { purpose: "CREDIT_TOP_UPS", brand: "mastercard", last4: "4444", expMonth: 1, expYear: 2031, paysFor: "credit top-ups (automatic top-up and `spaceboy topup --charge`)", howToReplace: "complete one top-up checkout (`spaceboy topup <amount>`, or Billing in the console): your card replaces it. The card portal does not reach this card." },
            ],
        }
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0, recentEntries: [] } })
        mockGraphqlResponse({ usageBilling: ending })
        expect(await run(["billing", "show"])).toBe(0)
        const output = stdoutLines.join("")
        expect(output).toContain(notice)
        expect(output).toContain(`Total: $0 a month from 2026-12-20`)
        expect(output).not.toContain("next invoice")
        expect(output).toContain("visa ending 4242 (expires 12/2034): pays for published projects and capacity")
        expect(output).toContain("mastercard ending 4444 (expires 1/2031): pays for credit top-ups")

        stdoutLines = []
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0, recentEntries: [] } })
        mockGraphqlResponse({ usageBilling: ending })
        expect(await run(["--json", "billing", "show"])).toBe(0)
        const json = JSON.parse(stdoutLines.join(""))
        expect(json.usageBilling.cancelsAt).toBe("2026-12-20T00:00:00Z")
        expect(json.usageBilling.cancellationNotice).toBe(notice)
        expect(json.usageBilling.monthlyTotalGoingForward.amount).toBe(0)
        expect(json.usageBilling.nextInvoice).toBe(null)
        expect(json.usageBilling.savedCards).toHaveLength(2)
    })

    it("billing resume from the CLI (an API key) prints the billing page for an owner or admin signed in, exit 4", async () => {
        const billingPage = "https://spaceboy.ai/console/billing?org=acme"
        const refusal = {
            message: `Resuming the subscription needs an owner or admin signed in: Resume on the billing page (${billingPage}), or "Don't cancel subscription" in the card portal. A cancellation is a person's choice, so API keys (the CLI's included) and agents cannot undo it: ask an owner or admin. Nothing was changed.`,
            extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "PERSON_REQUIRED", projectId: "", billingPageUrl: billingPage } },
        }
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse(undefined, [refusal])
        expect(await run(["--json", "billing", "resume"])).toBe(4)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.error.code).toBe("PERSON_REQUIRED")
        expect(output.error.action).toEqual({ kind: "open_url", value: billingPage })
        expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body).query).toContain("resumeUsageSubscription")

        stdoutLines = []
        stderrLines = []
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse(undefined, [refusal])
        expect(await run(["billing", "resume"])).toBe(4)
        expect(stderrLines.join("") + stdoutLines.join("")).toContain(billingPage)
    })

    it("billing show --json carries the whole billing object", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0, recentEntries: [] } })
        mockGraphqlResponse({ usageBilling: usageBilling([project("OK", 3)]) })

        expect(await run(["--json", "billing", "show"])).toBe(0)
        const output = JSON.parse(stdoutLines.join(""))
        expect(output.usageBilling.projectPrice).toEqual(price)
        expect(output.usageBilling.publishedProjects[0].usage[1].percent).toBe(3)
        expect(output.offerings).toBeUndefined()
    })

    it("billing manage opens the card portal only when asked, and passes a members-only refusal through", async () => {
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ createBillingPortalSession: { url: "https://billing.stripe.com/p/session/test" } })
        expect(await run(["--json", "billing", "manage"])).toBe(0)
        const opened = JSON.parse(stdoutLines.join(""))
        expect(opened.url).toBe("https://billing.stripe.com/p/session/test")
        // The credit top-up card lives elsewhere: the output says so, and how to replace it.
        expect(opened.topUpCardNote).toMatch(/managed separately.*spaceboy topup <amount>/)
        expect(lastVariables()).toMatchObject({ input: { accountId: "acct_1" } })

        stdoutLines = []
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse({ createBillingPortalSession: { url: "https://billing.stripe.com/p/session/test" } })
        expect(await run(["billing", "manage"])).toBe(0)
        expect(stdoutLines.join("")).toMatch(/credit top-ups .* managed separately/)

        stdoutLines = []
        mockGraphqlResponse(currentUserData)
        mockGraphqlResponse(undefined, [
            { message: "Only organization owners and admins can manage billing.", extensions: { code: "PERMISSION_DENIED" } },
        ])
        expect(await run(["--json", "billing", "manage"])).not.toBe(0)
        expect(JSON.parse(stdoutLines.join("")).error.message).toContain("owners and admins")
    })

    it("help text names no prices and no model: both come from the server", async () => {
        for (const args of [["billing", "--help"], ["billing", "publish", "--help"], ["billing", "capacity", "--help"], ["billing", "capacity", "add", "--help"]]) {
            stdoutLines = []
            stderrLines = []
            await run(args)
            const help = stdoutLines.join("") + stderrLines.join("")
            expect(help, args.join(" ")).not.toMatch(/\$\d|\d+ a month|Premium|slot|tier/i)
        }
        stdoutLines = []
        await run(["billing", "--help"])
        const help = stdoutLines.join("") + stderrLines.join("")
        expect(help).toContain("publish")
        expect(help).toContain("manage")
    })
})
