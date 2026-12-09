import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetVersionWarningForTests } from "../src/client.js"
import { runCli } from "../src/program.js"

/**
 * The "walk as an agent" payment checks (report 2026-11-29, part D,
 * Spaceboy 1-8) against a fake server: what an agent sees, end to end, from
 * one command. Each check is the standard's line, not an implementation
 * detail. The fake answers by operation, so the order of calls is free.
 */

const P = 10
const checkoutUrl = "https://checkout.stripe.com/c/pay/cs_test_walk"
const account = {
    id: "acct_1",
    name: "Acme",
    slug: "acme",
    planCode: "FREE",
    billingStatus: "NONE",
    projectCount: 1,
    maxProjects: 1000,
    canUseApi: true,
    paidSiteQuantity: 0,
    paidAppQuantity: 0,
}
const currentUser = { currentUser: { id: "usr_1", email: "agent@example.com", username: "agent", accounts: [account], currentAccount: account } }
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
    rowCreatedAt: "2026-11-29T00:00:00Z",
}
const status = (state: string, extra: object = {}): object => ({
    projectPaymentStatus: {
        projectId: "prj_1",
        projectName: "Shop",
        organizationId: "acct_1",
        organizationName: "Acme",
        state,
        coveredBy: state === "PAID" ? "PUBLICATION" : "NONE",
        monthlyPriceUsd: state === "PAID" ? P : null,
        renewsOn: state === "PAID" ? "2026-12-29" : null,
        checkoutUrl: state === "AWAITING_CHECKOUT" ? checkoutUrl : null,
        checkoutExpiresAt: state === "AWAITING_CHECKOUT" ? "2026-11-30T00:00:00Z" : null,
        detail: state,
        ...extra,
    },
})
const paymentRequired = {
    message: `Publishing this project costs $${P} a month. A person adds a card once at this checkout link: ${checkoutUrl}`,
    extensions: {
        code: "FAILED_PRECONDITION",
        usageBilling: { code: "PAYMENT_REQUIRED", projectId: "prj_1", amountUsd: P, currency: "usd", interval: "month", checkoutUrl, url: checkoutUrl, nextCommand: "spaceboy deploy --project prj_1 --target production" },
    },
}

let configDir: string
let stdout: string[]
let stderr: string[]
/** What the fake server answers per operation (by a substring of the query). */
let routes: Array<{ match: string; answer: () => { data?: unknown; errors?: unknown[] } }>

function route(match: string, answer: () => { data?: unknown; errors?: unknown[] }): void {
    routes.unshift({ match, answer })
}

function events(): Array<Record<string, unknown>> {
    return stdout
        .join("")
        .split("\n")
        .flatMap((line) => {
            try {
                const value = JSON.parse(line) as unknown
                return value && typeof value === "object" && "event" in value ? [value as Record<string, unknown>] : []
            } catch {
                return []
            }
        })
}

function run(args: string[]): Promise<number> {
    return runCli(["node", "spaceboy", ...args])
}

describe("walk as an agent: Spaceboy payments (fakes)", () => {
    beforeEach(() => {
        resetVersionWarningForTests()
        configDir = mkdtempSync(join(tmpdir(), "spaceboy-walk-"))
        process.env["REPOBOT_CONFIG_PATH"] = join(configDir, "config.json")
        process.env["REPOBOT_API_KEY"] = "rbk_test_token"
        process.env["REPOBOT_API_URL"] = "https://api.test/graphql"
        process.env["SPACEBOY_PAYMENT_POLL_MS"] = "5"
        process.env["SPACEBOY_PAYMENT_HEARTBEAT_MS"] = "1"
        delete process.env["REPOBOT_ACCOUNT"]
        stdout = []
        stderr = []
        routes = [
            { match: "currentUser", answer: () => ({ data: currentUser }) },
            { match: "cicdHealth", answer: () => ({ data: { cicdHealth: { projectId: "prj_1", overall: "NO_DATA", generatedAt: "x", groups: [] } } }) },
            { match: "Promotion", answer: () => ({ errors: [{ message: "This project is not published yet.", extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "NOT_PUBLISHED", projectId: "prj_1" } } }] }) },
            { match: "usageBilling(", answer: () => ({ data: { usageBilling: { model: "USAGE", publishedProjects: [] } } }) },
        ]
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (stdout.push(String(chunk)), true))
        vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (stderr.push(String(chunk)), true))
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init: { body: string }) => {
                const query = (JSON.parse(init.body) as { query: string }).query
                const handler = routes.find((candidate) => query.includes(candidate.match))
                const body = handler ? handler.answer() : { errors: [{ message: `fake: no route for ${query.slice(0, 60)}` }] }
                return { status: 200, headers: new Headers(), json: async () => body }
            }),
        )
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        rmSync(configDir, { recursive: true, force: true })
        for (const key of ["REPOBOT_CONFIG_PATH", "REPOBOT_API_KEY", "REPOBOT_API_URL", "SPACEBOY_PAYMENT_POLL_MS", "SPACEBOY_PAYMENT_HEARTBEAT_MS"]) {
            delete process.env[key]
        }
    })

    it("2. a project whose shape cannot be read yet is never reported paid: the wait keeps going and exits 6", async () => {
        route("publishProject", () => ({ data: { publishProject: { published: false, alreadyPublished: false, checkoutUrl, billing: { projectPrice: { amount: P } } } } }))
        route("projectPaymentStatus", () => ({ data: status("UNKNOWN") }))
        route("projectDeployShape", () => ({ data: { projectDeployShape: { publishPurchaseOffering: null } } }))
        const exit = await run(["--json", "billing", "publish", "--project", "prj_1", "--wait", "--timeout", "0.002"])
        expect(exit).toBe(6)
        expect(events().some((event) => event.event === "paid")).toBe(false)
        expect(events().some((event) => event.event === "waiting" && event.state === "UNKNOWN")).toBe(true)
    })

    it("3-4. `deploy --target production` with no flags: the one link (project, organization, price, renewal), heartbeats, paid within a poll, then the deploy continues by itself", async () => {
        let paid = false
        let polls = 0
        route("userDidRequestEnvironmentDeploy", () => (paid ? { data: { userDidRequestEnvironmentDeploy: deployRow } } : { errors: [paymentRequired] }))
        route("projectPaymentStatus", () => {
            polls += 1
            if (polls >= 4) {
                paid = true
            }
            return { data: status(paid ? "PAID" : "AWAITING_CHECKOUT") }
        })
        const exit = await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])
        expect(exit).toBe(0)
        const seen = events()
        const required = seen.find((event) => event.event === "payment_required")!
        expect(required).toMatchObject({ projectId: "prj_1", projectName: "Shop", organizationName: "Acme", amountUsd: P, currency: "usd", interval: "month", checkoutUrl })
        expect(required.renews).toBeDefined()
        expect(seen.some((event) => event.event === "waiting" && typeof event.remaining_s === "number")).toBe(true)
        expect(seen.find((event) => event.event === "paid")).toMatchObject({ projectName: "Shop", organizationName: "Acme", monthlyUsd: P, renewsOn: "2026-12-29" })
        expect(seen.at(-1)).toMatchObject({ event: "deployed" })
    })

    it("3 (CI). `--no-wait-for-payment` exits 4 with the paywall shape: code, amount, currency, complete command, link, retry", async () => {
        route("userDidRequestEnvironmentDeploy", () => ({ errors: [paymentRequired] }))
        const exit = await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--no-wait-for-payment"])
        expect(exit).toBe(4)
        const error = (JSON.parse(stdout.join("")) as { error: { code: string; details: { usageBilling: Record<string, unknown> } } }).error
        expect(error.code).toBe("PAYMENT_REQUIRED")
        expect(error.details.usageBilling).toMatchObject({ amountUsd: P, currency: "usd", url: checkoutUrl })
        expect(String(error.details.usageBilling.nextCommand)).toMatch(/^spaceboy deploy --project prj_1 --target production/)
    })

    it("5. `billing wait --project` re-attaches to the same pending link and reports paid", async () => {
        let polls = 0
        route("projectPaymentStatus", () => ((polls += 1) >= 3 ? { data: status("PAID") } : { data: status("AWAITING_CHECKOUT") }))
        const exit = await run(["--json", "billing", "wait", "--project", "prj_1", "--timeout", "1"])
        expect(exit).toBe(0)
        expect(events()[0]).toMatchObject({ event: "payment_required", checkoutUrl, expiresAt: "2026-11-30T00:00:00Z" })
        expect(events().find((event) => event.event === "paid")).toMatchObject({ event: "paid", projectId: "prj_1" })
        expect(events().at(-1)).toMatchObject({ event: "next", command: "spaceboy deploy --project prj_1 --target production" })
    })

    it("5b. `billing wait --project` after the terminal died: the link expired, so it opens a fresh one, says so, never charges, then waits to paid", async () => {
        let polls = 0
        let publishes = 0
        route("projectPaymentStatus", () => {
            polls += 1
            return { data: polls === 1 ? status("NOT_PAID", { checkoutExpired: true, monthlyPriceUsd: 20 }) : polls >= 4 ? status("PAID") : status("AWAITING_CHECKOUT") }
        })
        route("publishProject", () => {
            publishes += 1
            return { data: { publishProject: { published: false, alreadyPublished: false, checkoutUrl, price: { amount: 20, currency: "usd", interval: "month" }, checkoutExpiresAt: "2026-12-01T00:00:00Z", checkoutReused: false, checkoutReplacedExpired: true, billing: { projectPrice: { amount: P } } } } }
        })
        const exit = await run(["--json", "billing", "wait", "--project", "prj_1", "--timeout", "1"])
        expect(exit).toBe(0)
        expect(publishes).toBe(1)
        // The price is the one this organization is charged (its plan's $20), not the per-project $10.
        expect(events()[0]).toMatchObject({ event: "payment_required", checkoutUrl, amountUsd: 20, previousLinkExpired: true, expiresAt: "2026-12-01T00:00:00Z", projectName: "Shop", organizationName: "Acme" })
        expect(events().find((event) => event.event === "paid")).toMatchObject({ projectId: "prj_1" })
        // Never a charge from re-attaching: no confirmation is sent.
        const sent = (vi.mocked(fetch).mock.calls as unknown as Array<[string, { body: string }]>)
            .map((call) => JSON.parse(call[1].body) as { query: string; variables: Record<string, unknown> })
            .find((body) => body.query.includes("publishProject"))!
        expect(sent.variables).toEqual({ input: { projectId: "prj_1" } })
    })

    it("5c. two terminals on one project: `billing wait` while a link is open prints the same link and opens no second checkout", async () => {
        let publishes = 0
        let polls = 0
        route("projectPaymentStatus", () => ((polls += 1) >= 3 ? { data: status("PAID") } : { data: status("AWAITING_CHECKOUT") }))
        route("publishProject", () => {
            publishes += 1
            return { errors: [{ message: "must not be called" }] }
        })
        expect(await run(["billing", "wait", "--project", "prj_1", "--timeout", "1"])).toBe(0)
        expect(publishes).toBe(0)
        expect(stdout.join("")).toContain(checkoutUrl)
    })

    it("8. `deploy --target production --confirm-charge` (saved card) ends with the receipt line, then the live URL", async () => {
        route("userDidRequestEnvironmentDeploy", () => ({ data: { userDidRequestEnvironmentDeploy: { ...deployRow, status: "SUCCEEDED", resultUrl: "https://shop.spaceboy.app" } } }))
        route("projectPaymentStatus", () => ({ data: status("PAID", { coveredBy: "SUBSCRIPTION", monthlyPriceUsd: 20 }) }))
        route("environmentInfrastructure", () => ({ data: { environmentInfrastructure: { hostingUrl: "https://shop.spaceboy.app", graphqlUrl: null } } }))
        expect(await run(["deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--confirm-charge", "20"])).toBe(0)
        const lines = stdout.join("").trim().split("\n")
        expect(lines.at(-2)).toContain("Paid: Shop (prj_1) in Acme (acct_1), its own subscription, $20 a month, renews on 2026-12-29.")
        expect(lines.at(-1)).toContain("Live: https://shop.spaceboy.app")
    })

    it("8 (JSON). the receipt rides on the deploy result when this command charged", async () => {
        route("userDidRequestEnvironmentDeploy", () => ({ data: { userDidRequestEnvironmentDeploy: { ...deployRow, status: "SUCCEEDED", resultUrl: "https://shop.spaceboy.app" } } }))
        route("projectPaymentStatus", () => ({ data: status("PAID") }))
        route("environmentInfrastructure", () => ({ data: { environmentInfrastructure: { hostingUrl: "https://shop.spaceboy.app", graphqlUrl: null } } }))
        expect(await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait", "--confirm-charge", String(P)])).toBe(0)
        const output = JSON.parse(stdout.join("")) as { receipt: Record<string, unknown>; endpoints: { appUrl: string } }
        expect(output.receipt).toMatchObject({ projectId: "prj_1", projectName: "Shop", organizationName: "Acme", monthlyUsd: P, renewsOn: "2026-12-29" })
        expect(output.endpoints.appUrl).toBe("https://shop.spaceboy.app")
    })

    it("3 (earlier plans). the one link names the project, organization and the plan's real price; the wait continues the deploy and ends with receipt and URL", async () => {
        let paid = false
        let polls = 0
        const earlier = {
            message: "Publishing Shop (Acme) to production adds its own subscription at $20/month, renewing monthly until cancelled.",
            extensions: {
                code: "FAILED_PRECONDITION",
                usageBilling: { code: "PAYMENT_REQUIRED", projectId: "prj_1", projectName: "Shop", organizationName: "Acme", amountUsd: 20, currency: "usd", interval: "month", renews: "monthly until cancelled", checkoutUrl, url: checkoutUrl, expiresAt: "2026-12-01T00:00:00Z", nextCommand: "spaceboy deploy --project prj_1 --target production" },
            },
        }
        route("userDidRequestEnvironmentDeploy", () => (paid ? { data: { userDidRequestEnvironmentDeploy: { ...deployRow, status: "SUCCEEDED", resultUrl: "https://shop.spaceboy.app" } } } : { errors: [earlier] }))
        route("projectPaymentStatus", () => {
            polls += 1
            paid = polls >= 3
            return { data: paid ? status("PAID", { coveredBy: "SUBSCRIPTION", monthlyPriceUsd: 20 }) : status("AWAITING_CHECKOUT", { monthlyPriceUsd: 20 }) }
        })
        route("environmentInfrastructure", () => ({ data: { environmentInfrastructure: { hostingUrl: "https://shop.spaceboy.app", graphqlUrl: null } } }))
        expect(await run(["deploy", "--project", "prj_1", "--target", "production", "--no-wait"])).toBe(0)
        const text = stdout.join("")
        expect(text).toContain("Publishing Shop (Acme) costs $20 a month, renewing monthly until cancelled.")
        expect(text).toContain(checkoutUrl)
        const lines = text.trim().split("\n")
        expect(lines.at(-2)).toContain("Paid: Shop (prj_1) in Acme (acct_1), its own subscription, $20 a month")
        expect(lines.at(-1)).toContain("Live: https://shop.spaceboy.app")
    })

    it("4. earlier plans: whoami and billing show say what really pays (project subscriptions and their total), never \"0 paid slots\"", async () => {
        const enterprise = { ...account, planCode: "BUSINESS", billingStatus: "ACTIVE" }
        route("currentUser", () => ({ data: { currentUser: { ...currentUser.currentUser, accounts: [enterprise], currentAccount: enterprise } } }))
        route("usageBilling(", () => ({ data: { usageBilling: { model: "LEGACY" } } }))
        route("usageSummary", () => ({ data: { usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0, autoTopUpEnabled: false } } }))
        route("billingOfferings", () => ({ data: { billingOfferings: [] } }))
        const paidProject = (id: string, name: string): object => ({ projectId: id, projectName: name, servesProduction: id === "prj_a", coveredBy: "OWN_SUBSCRIPTION", detail: "Paid by its own subscription (active, $20 a month).", monthlyPriceUsd: 20, renewsOn: "2026-12-30", stripeSubscriptionId: `sub_${id}`, lapse: null })
        route("billingCoverage", () => ({
            data: {
                billingCoverage: {
                    paidSiteQuantity: 0,
                    paidAppQuantity: 0,
                    complimentaryAppSlots: 0,
                    complimentaryEnterprise: false,
                    pooledSlots: 0,
                    projectsMonthlyTotalUsd: 40,
                    projects: [paidProject("prj_a", "Shop A"), paidProject("prj_b", "Shop B")],
                    plannedLapseActions: [],
                },
            },
        }))
        expect(await run(["whoami"])).toBe(0)
        const said = stdout.join("") + stderr.join("")
        expect(said).toContain("pays on the earlier plans (2 project subscriptions ($40 a month), Enterprise)")
        expect(said).not.toMatch(/0 paid slot/)
        stdout = []
        stderr = []
        expect(await run(["billing", "show"])).toBe(0)
        const shown = stdout.join("")
        expect(shown).not.toMatch(/0 paid (slot|site|app)/)
        // The paid project that is not serving yet is listed, with price and renewal.
        expect(shown).toMatch(/Shop B \(prj_b\)\s+offline\s+own subscription\s+\$20\s+2026-12-30/)
        expect(shown).toContain("Project subscriptions and publications: $40 a month.")
    })

    it("1/6. `billing show --json` for an organization paying per project carries no FREE/0-paid fields to contradict it", async () => {
        route("usageSummary", () => ({ data: { usageSummary: { creditBalanceUsd: 0, planCreditBalanceUsd: 0 } } }))
        route("usageBilling(", () => ({ data: { usageBilling: { model: "USAGE", publishedProjects: [] } } }))
        route("billingCoverage", () => ({ data: { billingCoverage: { paidSiteQuantity: 0, paidAppQuantity: 0, complimentaryAppSlots: 0, complimentaryEnterprise: false, pooledSlots: 0, projects: [{ projectId: "prj_1", projectName: "Shop", servesProduction: true, coveredBy: "PUBLICATION", detail: "Published on per-project billing.", monthlyPriceUsd: P, stripeSubscriptionId: null, lapse: null }], plannedLapseActions: [] } } }))
        expect(await run(["--json", "billing", "show"])).toBe(0)
        const shown = JSON.parse(stdout.join("")) as { model: string; account: Record<string, unknown>; projects: Array<Record<string, unknown>> }
        expect(shown.model).toBe("PER_PROJECT")
        expect(shown.account.planCode).toBe(undefined)
        expect(shown.account.paidAppQuantity).toBe(undefined)
        expect(shown.projects[0]).toMatchObject({ projectId: "prj_1", coveredBy: "PUBLICATION", monthlyPriceUsd: P, blocked: false })
    })

    it("7. with a card on file, no link: exit 4 CHARGE_CONFIRMATION_REQUIRED whose action is a complete command naming the project", async () => {
        route("userDidRequestEnvironmentDeploy", () => ({
            errors: [
                {
                    message: `Publishing this project adds $${P} a month to the card on file. Nothing was charged.`,
                    extensions: { code: "FAILED_PRECONDITION", usageBilling: { code: "CHARGE_CONFIRMATION_REQUIRED", projectId: "prj_1", amountUsd: P, currency: "usd", interval: "month", nextCommand: `spaceboy deploy --project prj_1 --target production --confirm-charge ${P}` } },
                },
            ],
        }))
        expect(await run(["--json", "deploy", "--project", "prj_1", "--target", "production", "--no-wait"])).toBe(4)
        const error = (JSON.parse(stdout.join("")) as { error: { code: string; action: { kind: string; value: string } } }).error
        expect(stdout.join("")).not.toContain('"event"')
        expect(error.code).toBe("CHARGE_CONFIRMATION_REQUIRED")
        expect(error.action).toEqual({ kind: "run_command", value: `spaceboy deploy --project prj_1 --target production --confirm-charge ${P}` })
    })
})
