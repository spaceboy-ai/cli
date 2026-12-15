import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { dashboardUrl } from "../config.js"
import { CliError, EXIT_FAILURE, EXIT_PAYMENT_TIMEOUT, EXIT_USAGE } from "../errors.js"
import {
    AddProjectCapacityData,
    BillingOfferingsData,
    ChargeUsageTopUpData,
    CreateBillingOfferingCheckoutData,
    CreateBillingPortalSessionData,
    CreateUsageTopUpCheckoutSessionData,
    CurrentUserData,
    GqlAccount,
    GqlBillingPublishedProject,
    GqlUsageBilling,
    ProjectDeployShapeData,
    ProjectPaymentStatus,
    ProjectPaymentStatusData,
    PublishProjectData,
    RemoveProjectCapacityData,
    ResumeUsageSubscriptionData,
    BillingCoverage,
    BillingCoverageData,
    BillingProjectCoverage,
    SetAutoCapacityData,
    SetAutoTopUpData,
    UsageBillingData,
    UsageBuildCreditsData,
    UsageSummaryData,
    UsageTopUpWatchData,
    addProjectCapacityMutation,
    billingCoverageQuery,
    billingOfferingsQuery,
    chargeUsageTopUpMutation,
    createBillingOfferingCheckoutMutation,
    createBillingPortalSessionMutation,
    createUsageTopUpCheckoutSessionMutation,
    currentUserQuery,
    projectDeployShapeQuery,
    projectPaymentStatusQuery,
    publishProjectMutation,
    removeProjectCapacityMutation,
    resumeUsageSubscriptionMutation,
    setAutoCapacityMutation,
    setAutoTopUpMutation,
    usageBillingQuery,
    usageBuildCreditsQuery,
    usageSummaryQuery,
    usageTopUpWatchQuery,
} from "../operations.js"
import {
    printDiagnostic,
    printJson,
    printJsonLine,
    printLine,
    printSuccess,
    printTable,
} from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"
import { paymentsWithoutStripeNote } from "./stripe.js"

const pollIntervalMs = 5_000
const defaultWaitTimeoutMinutes = 15

const buyableOfferings = ["SITE", "APP", "BUSINESS"] as const
type BuyableOffering = (typeof buyableOfferings)[number]

/** The plan tiers of the pre-offerings billing model, for a helpful error. */
const retiredPlans = ["STARTER", "PRO", "TEAM"] as const

export function registerBillingCommands(program: Command): void {
    // Help text names no prices and no model: the server says which model an
    // organization is on (`billing show`), and prices are its data.
    const billing = program
        .command("billing")
        .description("What the organization pays for, its prices, and how to publish (details: `spaceboy billing show`)")

    billing
        .command("show", { isDefault: true })
        .description("Show what the organization pays for, its prices, published projects, and credits")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const [usageData, usageBilling] = await Promise.all([
                graphqlRequest<UsageSummaryData>(usageSummaryQuery, {
                    input: { accountId: account.id },
                }),
                fetchUsageBilling(account.id),
            ])
            const usage = usageData.usageSummary
            if (usageBilling?.model !== "USAGE") {
                // The organization's existing billing (or a server without the
                // per-project model): exactly today's output, offerings included.
                await showLegacyBilling(account, usage, json)
                return
            }
            const buildCreditsUsd = await fetchBuildCredits(account.id)
            const coverage = await fetchCoverage(account.id)
            if (json) {
                // One model: what covers each project. The earlier plans'
                // fields (planCode, paid slot counts) do not apply here and
                // are not sent, so nothing contradicts it.
                printJson({
                    model: "PER_PROJECT",
                    usageBilling,
                    account: {
                        id: account.id,
                        name: account.name,
                        projectCount: account.projectCount,
                        maxProjects: account.maxProjects,
                        canUseApi: account.canUseApi,
                    },
                    projects: coverageProjects(coverage),
                    usage: buildCreditsUsd === undefined ? usage : { ...usage, buildCreditsUsd },
                })
                return
            }
            printLine(`${account.name}`)
            printUsageBilling(usageBilling)
            // A project serving production with nothing paying for it is
            // always said, with what happens and when (friction 48).
            const uncovered = (await fetchCoverage(account.id))?.projects.filter((project) => project.coveredBy === "NONE") ?? []
            for (const project of uncovered) {
                printLine(`NOT COVERED: ${project.projectName} (${project.projectId}). ${project.detail}`)
            }
            printLine("")
            const creditBalanceUsd = usage.creditBalanceUsd + usage.planCreditBalanceUsd
            if (buildCreditsUsd === undefined) {
                // An older server cannot say what builds may use; say what is
                // known rather than a figure builds may not be able to spend.
                printLine(`Credits: $${creditBalanceUsd.toFixed(2)} (only paid-in credit pays for iOS and Android app builds)`)
                return
            }
            printLine(`Credits for iOS and Android app builds: $${buildCreditsUsd.toFixed(2)} available (paid-in credit only)`)
            const grantedUsd = Math.max(0, creditBalanceUsd - buildCreditsUsd)
            if (grantedUsd >= 0.005) {
                printLine(`Granted credit: $${grantedUsd.toFixed(2)}. It pays for agent time and other usage, not app builds. Add paid credit with \`spaceboy topup <amount>\`.`)
            }
        })

    billing
        .command("manage")
        .description("Open the card and invoice portal (organization owners and admins)")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const data = await graphqlRequest<CreateBillingPortalSessionData>(createBillingPortalSessionMutation, {
                input: { accountId: account.id, returnUrl: `${dashboardUrl()}/organization/billing?org=${account.slug}` },
            })
            const url = data.createBillingPortalSession.url
            if (json) {
                printJson({ url, topUpCardNote: TOP_UP_CARD_NOTE })
                return
            }
            printLine("Card, invoices and cancellation for published projects (a person opens this link; it expires shortly):")
            printLine("")
            printLine(`  ${url}`)
            printLine("")
            printLine(TOP_UP_CARD_NOTE)
        })

    billing
        .command("resume")
        .description(
            "Resume a subscription set to end at the period end (an owner or admin signed in; from an API key this prints the billing page to do it there)",
        )
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const data = await graphqlRequest<ResumeUsageSubscriptionData>(resumeUsageSubscriptionMutation, {
                input: { accountId: account.id, idempotencyKey: newIdempotencyKey() },
            })
            const usageBilling = data.resumeUsageSubscription
            if (json) {
                printJson({ resumed: !usageBilling.cancelsAt, usageBilling })
                return
            }
            if (usageBilling.cancelsAt) {
                throw new CliError(usageBilling.cancellationNotice ?? "The subscription is still set to end.", EXIT_FAILURE)
            }
            printSuccess("The subscription renews as before: published projects stay online.")
            printUsageBilling(usageBilling)
        })

    billing
        .command("publish")
        .description(
            "Pay for a project only (it never deploys; `spaceboy deploy --project <id> --target production` pays AND ships in one command). Prints the one card link for a person when no card is on file (--wait waits until the payment provider confirms it; exit 6 on timeout); never charges a card on file without --confirm-charge equal to the price AND a person approving that charge at the one link it prints (it waits); ends by naming the deploy command",
        )
        .option("--project <projectId>", "the project (default: the folder's `spaceboy init` link)")
        .option("--confirm-charge <usd>", "the monthly price you agree to (must equal it; otherwise nothing is charged, exit 4); then a person approves the charge at the one link this prints, and the command waits and carries on")
        .option("--wait", "when a card link is printed, wait until the payment provider confirms it (heartbeat every 30 s; ends paid only on confirmed coverage)")
        .option("--timeout <minutes>", "how long --wait waits", String(defaultWaitTimeoutMinutes))
        .action(async (options: { project?: string; confirmCharge?: string; wait?: boolean; timeout: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const projectId = requireProjectId(options.project)
            const confirmChargeUsd = parseConfirmCharge(options.confirmCharge)
            const timeoutMinutes = parseTimeoutMinutes(options.timeout)
            // A payments app also needs its own Stripe key before the
            // production deploy that follows; say so before anything is
            // bought rather than at that deploy's refusal. Informational,
            // never blocking.
            const stripeNote = await paymentsWithoutStripeNote(projectId)
            if (stripeNote && !json) {
                printDiagnostic(`Note: ${stripeNote.message}`)
            }
            const data = await graphqlRequest<PublishProjectData>(publishProjectMutation, {
                input: { projectId, ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}) },
            })
            const result = data.publishProject
            // The price THIS organization's publish charges (an older server
            // sends no `price`: its per-project price is the one it charges).
            const price = result.price === undefined ? result.billing.projectPrice.amount : (result.price?.amount ?? null)
            if (result.published) {
                if (json) {
                    // An older server sends no alreadyPublished: false is the safe reading.
                    const status = result.alreadyPublished ? undefined : await readPaymentStatus(projectId)
                    printJson({
                        published: true,
                        alreadyPublished: result.alreadyPublished ?? false,
                        projectId,
                        ...(status?.state === "PAID" ? { receipt: receiptEvent(status) } : {}),
                        ...(stripeNote ? { stripe: { connected: false, note: stripeNote.message, next: stripeNote.next } } : {}),
                    })
                    return
                } else if (result.alreadyPublished) {
                    printSuccess(`Already published; nothing was bought or charged. Next: \`spaceboy deploy --project ${projectId} --target production\`.`)
                } else {
                    const status = await readPaymentStatus(projectId)
                    printSuccess(status?.state === "PAID" ? receiptLine(status) : `Published: ${price === null ? "its monthly price" : `$${price} a month`}.`)
                    printLine(`Next: \`spaceboy deploy --project ${projectId} --target production\` (billing publish only pays; the deploy ships).`)
                }
                return
            }
            const status = await readPaymentStatus(projectId)
            if (!options.wait) {
                if (json) {
                    printJson({ published: false, ...paymentRequiredFields(projectId, price, result.checkoutUrl ?? "", status, result.checkoutExpiresAt ?? null) })
                } else {
                    printCheckout(price, result.checkoutUrl ?? "", status, linkNote(result))
                }
                return
            }
            if (json) {
                printJsonLine({ event: "payment_required", ...paymentRequiredFields(projectId, price, result.checkoutUrl ?? "", status, result.checkoutExpiresAt ?? null) })
            } else {
                printCheckout(price, result.checkoutUrl ?? "", status, linkNote(result))
                printDiagnostic(`Waiting for checkout to complete (Ctrl-C stops waiting; \`spaceboy billing wait --project ${projectId}\` re-attaches)…`)
            }
            const paid = await waitForProjectCovered(projectId, timeoutMinutes, json)
            if (json) {
                printJsonLine({ event: "next", command: `spaceboy deploy --project ${projectId} --target production` })
            } else if (paid.state === "PAID") {
                printLine(`Next: \`spaceboy deploy --project ${projectId} --target production\` (billing publish only pays; the deploy ships).`)
            }
        })

    billing
        .command("wait")
        .description(
            "Re-attach to a pending payment for a project (after the terminal that printed the link stopped): prints the same open card link again (a fresh one, said so, when it expired), waits until the payment provider confirms it, heartbeat every 30 s; never opens a second link while one is open; exit 0 paid, 4 refused (a card on file needs --confirm-charge through `spaceboy deploy`), 6 timed out (the link stays valid until the time printed)",
        )
        .option("--project <projectId>", "the project (default: the folder's `spaceboy init` link)")
        .option("--timeout <minutes>", "how long to wait", String(defaultWaitTimeoutMinutes))
        .action(async (options: { project?: string; timeout: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const projectId = requireProjectId(options.project)
            const timeoutMinutes = parseTimeoutMinutes(options.timeout)
            const status = await readPaymentStatus(projectId)
            if (status?.state === "AWAITING_CHECKOUT" && status.checkoutUrl) {
                if (json) {
                    printJsonLine({ event: "payment_required", ...paymentRequiredFields(projectId, status.monthlyPriceUsd, status.checkoutUrl, status, status.checkoutExpiresAt), reattached: true })
                } else {
                    printLine(`Waiting for the card link for ${status.projectName} (${status.organizationName}), ${status.monthlyPriceUsd === null ? "" : `$${status.monthlyPriceUsd} a month, `}valid until ${status.checkoutExpiresAt ?? "it expires"}:`)
                    printLine(`  ${status.checkoutUrl}`)
                }
            } else if (status?.state === "NOT_PAID") {
                // No link open (never opened, or it expired unpaid): open the
                // one link now. Never a charge: without --confirm-charge the
                // server refuses a card on file (exit 4) instead.
                const data = await graphqlRequest<PublishProjectData>(publishProjectMutation, { input: { projectId } })
                const result = data.publishProject
                if (result.checkoutUrl) {
                    const price = result.price === undefined ? status.monthlyPriceUsd : (result.price?.amount ?? null)
                    const expired = result.checkoutReplacedExpired === true || status.checkoutExpired === true
                    if (json) {
                        printJsonLine({
                            event: "payment_required",
                            ...paymentRequiredFields(projectId, price, result.checkoutUrl, status, result.checkoutExpiresAt ?? null),
                            ...(expired ? { previousLinkExpired: true } : {}),
                        })
                    } else {
                        printCheckout(price, result.checkoutUrl, status, expired ? "The earlier card link expired unpaid, so this is a new one." : linkNote(result))
                    }
                }
            }
            const paid = await waitForProjectCovered(projectId, timeoutMinutes, json)
            if (paid.state === "PAID") {
                if (json) {
                    printJsonLine({ event: "next", command: `spaceboy deploy --project ${projectId} --target production` })
                } else {
                    printLine(`Next: \`spaceboy deploy --project ${projectId} --target production\` ships it (already paid: nothing more is charged).`)
                }
            }
        })

    const capacity = billing
        .command("capacity")
        .description("More room for a published project: each capacity adds the included amounts again for a monthly price")
    capacity
        .command("add")
        .description("Add capacity to a published project (prorated now; needs --confirm-charge equal to the price)")
        .option("--project <projectId>", "the project (default: the folder's `spaceboy init` link)")
        .option("--count <n>", "how many to add", "1")
        .option("--confirm-charge <usd>", "the monthly total you agree to (count x price); otherwise nothing is charged, exit 4; then a person approves the charge at the one link this prints, and the command waits and carries on")
        .action(async (options: { project?: string; count: string; confirmCharge?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const projectId = requireProjectId(options.project)
            const count = parseCount(options.count)
            const confirmChargeUsd = parseConfirmCharge(options.confirmCharge)
            const data = await graphqlRequest<AddProjectCapacityData>(addProjectCapacityMutation, {
                input: { projectId, count, ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}) },
            })
            reportProject(data.addProjectCapacity, projectId, json, "Capacity added")
        })
    capacity
        .command("remove")
        .description("Remove capacity from the end of this billing period (the room stays until then)")
        .option("--project <projectId>", "the project (default: the folder's `spaceboy init` link)")
        .option("--count <n>", "how many to remove", "1")
        .action(async (options: { project?: string; count: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const projectId = requireProjectId(options.project)
            const data = await graphqlRequest<RemoveProjectCapacityData>(removeProjectCapacityMutation, {
                input: { projectId, count: parseCount(options.count) },
            })
            reportProject(data.removeProjectCapacity, projectId, json, "Capacity removed from the end of this billing period")
        })
    capacity
        .command("auto")
        .description(
            "Let a project that runs out of room get more capacity by itself, up to --max per project (each at the capacity price); off by default",
        )
        .requiredOption("--max <n>", "most capacity added automatically per project; 0 turns it off")
        .option("--confirm-charge <usd>", "turning it on: the price of one capacity, confirmed; then a person approves the charge at the one link this prints, and the command waits and carries on")
        .action(async (options: { max: string; confirmCharge?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const max = Number(options.max)
            if (!Number.isInteger(max) || max < 0) {
                throw new CliError(`--max takes a whole number (0 turns it off), not "${options.max}".`, EXIT_USAGE)
            }
            const confirmChargeUsd = parseConfirmCharge(options.confirmCharge)
            const account = await resolveAccount()
            const data = await graphqlRequest<SetAutoCapacityData>(setAutoCapacityMutation, {
                input: { accountId: account.id, max, ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}) },
            })
            if (json) {
                printJson({ autoCapacityMax: data.setAutoCapacity.autoCapacityMax })
                return
            }
            printSuccess(
                max === 0
                    ? "Automatic capacity is off."
                    : `Automatic capacity is on: up to ${max} per project, $${data.setAutoCapacity.capacityPrice.amount} a month each.`,
            )
        })

    // Organizations on their existing billing buy here, as before (it works,
    // but is out of the help: new organizations publish with `billing
    // publish`); the server routes a per-project organization's site/app
    // purchase to publishing and refuses the old plans to it.
    billing
        .command("buy", { hidden: true })
        .alias("upgrade")
        .description(
            "For an organization on its existing billing (see `spaceboy billing show`): publish a site or app, or add the Enterprise unlock. Prints a checkout link, or applies it in place when the subscription can absorb it",
        )
        .argument("<item>", "site, app, or business")
        .option(
            "--project <projectId>",
            "site/app: the project to publish (default: the folder's `spaceboy init` link)",
        )
        .option("--interval <interval>", "month or year (annual is ~17% off)", "month")
        .option(
            "--confirm-charge <usd>",
            "usage billing, card on file: confirm the monthly amount this publish adds (must equal the price; otherwise nothing is charged); then a person approves the charge at the one link this prints, and the command waits and carries on",
        )
        .option("--wait", "keep watching until the purchase lands")
        .option(
            "--timeout <minutes>",
            "how long --wait watches the checkout",
            String(defaultWaitTimeoutMinutes),
        )
        .action(
            async (
                offeringArgument: string,
                options: {
                    project?: string
                    interval: string
                    confirmCharge?: string
                    wait?: boolean
                    timeout: string
                },
            ) => {
                const confirmChargeUsd = parseConfirmCharge(options.confirmCharge)
                const json = program.opts<{ json?: boolean }>().json === true
                const offering = offeringArgument.toUpperCase() as BuyableOffering
                if (!(buyableOfferings as readonly string[]).includes(offering)) {
                    if ((retiredPlans as readonly string[]).includes(offering)) {
                        throw new CliError(
                            `The ${offeringArgument.toLowerCase()} plan was retired: sites and apps are now purchased per published project, and Enterprise unlocks org features (prices: \`spaceboy billing show\`). Use \`spaceboy billing buy site|app|business\`.`,
                            EXIT_USAGE,
                        )
                    }
                    throw new CliError(
                        (offering as string) === "FREE"
                            ? "Downgrades and cancellations run through the billing portal on the dashboard (Settings -> Billing)."
                            : `Unknown offering "${offeringArgument}". Use site, app, or business.`,
                        EXIT_USAGE,
                    )
                }
                const interval = options.interval.toUpperCase()
                if (interval !== "MONTH" && interval !== "YEAR") {
                    throw new CliError(
                        `Unknown interval "${options.interval}". Use month or year.`,
                        EXIT_USAGE,
                    )
                }
                const timeoutMinutes = parseTimeoutMinutes(options.timeout)
                // The server sells site/app slots per project and refuses a
                // checkout without one; resolve it before any API call.
                const projectId =
                    offering === "BUSINESS" ? undefined : requireProjectId(options.project)
                const account = await resolveAccount()
                if (
                    offering === "BUSINESS" &&
                    account.planCode === "BUSINESS" &&
                    account.billingStatus === "ACTIVE"
                ) {
                    if (json) {
                        printJson({ offering, alreadyActive: true })
                    } else {
                        printSuccess(`${account.name} already has the Enterprise unlock.`)
                    }
                    return
                }
                // The dashboard billing page reconciles the subscription when
                // it sees ?checkout=success, so the purchase lands even when
                // the Stripe webhook is delayed.
                const billingPage = `${dashboardUrl()}/organization/billing?org=${account.slug}`
                const data = await graphqlRequest<CreateBillingOfferingCheckoutData>(
                    createBillingOfferingCheckoutMutation,
                    {
                        input: {
                            accountId: account.id,
                            ...(projectId !== undefined ? { projectId } : {}),
                            offering,
                            interval,
                            successUrl: `${billingPage}&checkout=success`,
                            cancelUrl: `${billingPage}&checkout=canceled`,
                            idempotencyKey: newIdempotencyKey(),
                            ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}),
                        },
                    },
                )
                const { url, mode } = data.createBillingOfferingCheckout
                // SWAPPED: the purchase already happened (live subscription
                // updated in place, or the saved card was charged directly).
                if (mode === "SWAPPED") {
                    if (json) {
                        printJson({ offering, interval, mode })
                    } else {
                        printSuccess(
                            `Purchased ${describeOffering(offering)} — applied to the existing subscription, no checkout needed.`,
                        )
                    }
                    return
                }
                if (!options.wait) {
                    if (json) {
                        printJson({ checkoutUrl: url, offering, interval, mode })
                        return
                    }
                    printLine(`Buy ${describeOffering(offering)} by completing checkout here:`)
                    printLine("")
                    printLine(`  ${url}`)
                    printLine("")
                    printLine("The purchase activates automatically once checkout completes.")
                    return
                }
                if (json) {
                    printJsonLine({ event: "checkout", checkoutUrl: url, offering, interval })
                } else {
                    printLine(`Buy ${describeOffering(offering)} by completing checkout here:`)
                    printLine("")
                    printLine(`  ${url}`)
                    printLine("")
                    printDiagnostic("Waiting for checkout to complete (Ctrl-C stops watching)…")
                }
                await waitForPurchase(account, offering, timeoutMinutes, json, projectId)
            },
        )

    program
        .command("topup")
        .description(
            "Buy prepaid credits (used by iOS and Android app builds): prints a checkout link, or charges the saved card directly with --charge",
        )
        .argument("[amount]", "whole USD amount of credits to add")
        .option(
            "--charge",
            "charge the organization's saved card now — no browser, credits land immediately (requires one prior checkout to save a card)",
        )
        .option(
            "--auto <state>",
            "on or off — automatic top-ups from the saved card when the balance dips; alone toggles the setting, `on` with an amount arms it once that checkout completes",
        )
        .option("--wait", "keep watching until the credit lands, then exit 0")
        .option(
            "--timeout <minutes>",
            "how long --wait watches the checkout",
            String(defaultWaitTimeoutMinutes),
        )
        .option(
            "--monthly-cap <usd>",
            "with --auto: the most automatic top-ups may charge in a calendar month (whole USD; 0 = none). Never charged past without raising it",
        )
        .action(
            async (
                amountArgument: string | undefined,
                options: { charge?: boolean; auto?: string; wait?: boolean; timeout: string; monthlyCap?: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const auto = parseAutoState(options.auto)
                const monthlyCapUsd = parseMonthlyCap(options.monthlyCap)
                if (monthlyCapUsd !== undefined && auto === undefined) {
                    throw new CliError("`--monthly-cap` goes with `--auto on|off`.", EXIT_USAGE)
                }
                const timeoutMinutes = parseTimeoutMinutes(options.timeout)
                const account = await resolveAccount()

                if (options.charge === true) {
                    if (auto !== undefined || options.wait === true) {
                        throw new CliError(
                            "`--charge` completes on its own; it doesn't combine with --auto or --wait.",
                            EXIT_USAGE,
                        )
                    }
                    await chargeSavedCard(account.id, amountArgument, json)
                    return
                }

                // `topup --auto on|off` without an amount only changes the setting.
                if (auto !== undefined && amountArgument === undefined && options.wait !== true) {
                    const data = await graphqlRequest<SetAutoTopUpData>(setAutoTopUpMutation, {
                        input: { accountId: account.id, enabled: auto, ...(monthlyCapUsd !== undefined ? { monthlyCapUsd } : {}) },
                    })
                    const state = data.setAutoTopUp
                    if (json) {
                        printJson(state)
                        return
                    }
                    if (state.autoTopUpEnabled && !state.hasSavedPaymentMethod) {
                        printSuccess(
                            "Auto top-up enabled. No card is saved yet — it arms after your next completed checkout (`spaceboy topup`).",
                        )
                    } else {
                        printSuccess(
                            `Auto top-up ${state.autoTopUpEnabled ? "enabled" : "disabled"}` +
                                (state.autoTopUpMonthlyCapUsd !== undefined ? ` (at most $${state.autoTopUpMonthlyCapUsd} a month).` : "."),
                        )
                    }
                    return
                }
                if (auto === false) {
                    throw new CliError(
                        "`--auto off` doesn't combine with a top-up; run `spaceboy topup --auto off` on its own.",
                        EXIT_USAGE,
                    )
                }

                const usage = (
                    await graphqlRequest<UsageTopUpWatchData>(usageTopUpWatchQuery, {
                        input: { accountId: account.id },
                    })
                ).usageSummary
                const amountUsd =
                    amountArgument === undefined
                        ? usage.minimumTopUpUsd
                        : Number.parseInt(amountArgument, 10)
                if (!Number.isInteger(amountUsd) || amountUsd <= 0) {
                    throw new CliError(
                        "Amount must be a whole USD value, e.g. `spaceboy topup 20`.",
                        EXIT_USAGE,
                    )
                }
                // Baseline before minting, so a checkout completed between the
                // mint and the first poll still reads as a NEW topup entry.
                const baselineTopUpIds =
                    options.wait === true
                        ? new Set(
                              usage.recentEntries
                                  .filter((entry) => entry.entryType === "TOPUP")
                                  .map((entry) => entry.id),
                          )
                        : undefined
                // Success/cancel URLs are omitted on purpose: the server sends
                // the payer back to the dashboard Usage page, which applies the
                // credit on arrival.
                const data = await graphqlRequest<CreateUsageTopUpCheckoutSessionData>(
                    createUsageTopUpCheckoutSessionMutation,
                    {
                        input: {
                            accountId: account.id,
                            amountUsd,
                            ...(auto === true ? { enableAutoTopUp: true } : {}),
                        },
                    },
                )
                const url = data.createUsageTopUpCheckoutSession.url
                if (baselineTopUpIds === undefined) {
                    if (json) {
                        printJson({ checkoutUrl: url, amountUsd })
                        return
                    }
                    printTopUpLink(url, amountUsd, auto === true)
                    printLine("Credits apply automatically once checkout completes.")
                    return
                }
                if (json) {
                    printJsonLine({ event: "checkout", checkoutUrl: url, amountUsd })
                } else {
                    printTopUpLink(url, amountUsd, auto === true)
                    printDiagnostic("Waiting for checkout to complete (Ctrl-C stops watching)…")
                }
                await waitForTopUp(account.id, baselineTopUpIds, timeoutMinutes, json)
            },
        )
}

/**
 * The agent-executable top-up: charges the saved card off-session, no
 * browser round-trip. The server rejects it when no card is saved (the
 * first top-up must go through checkout, which saves the card).
 */
async function chargeSavedCard(
    accountId: string,
    amountArgument: string | undefined,
    json: boolean,
): Promise<void> {
    const usage = (
        await graphqlRequest<UsageSummaryData>(usageSummaryQuery, {
            input: { accountId },
        })
    ).usageSummary
    const amountUsd =
        amountArgument === undefined ? usage.minimumTopUpUsd : Number.parseInt(amountArgument, 10)
    if (!Number.isInteger(amountUsd) || amountUsd <= 0) {
        throw new CliError(
            "Amount must be a whole USD value, e.g. `spaceboy topup 20 --charge`.",
            EXIT_USAGE,
        )
    }
    if (!usage.hasSavedPaymentMethod) {
        throw new CliError(
            "No card is saved for this organization yet. Complete one checkout top-up first " +
                `(\`spaceboy topup ${amountUsd}\`) — it saves the card for future --charge top-ups.`,
        )
    }
    const data = await graphqlRequest<ChargeUsageTopUpData>(chargeUsageTopUpMutation, {
        input: { accountId, amountUsd, idempotencyKey: newIdempotencyKey() },
    })
    const charged = data.chargeUsageTopUp
    if (json) {
        printJson({
            chargedUsd: charged.amountUsd,
            creditBalanceUsd: charged.creditBalanceUsd,
        })
        return
    }
    printSuccess(
        `Charged the saved card $${charged.amountUsd} — ` +
            `$${charged.creditBalanceUsd.toFixed(2)} purchased credit available.`,
    )
}

function printTopUpLink(url: string, amountUsd: number, enablesAuto: boolean): void {
    printLine(`Add $${amountUsd} of usage credits by completing checkout here:`)
    printLine("")
    printLine(`  ${url}`)
    printLine("")
    if (enablesAuto) {
        printLine("Auto top-up arms once this checkout completes and the card is saved.")
    }
}

/** `--monthly-cap 100` (whole USD); undefined when absent. */
export function parseMonthlyCap(raw: string | undefined): number | undefined {
    if (raw === undefined) {
        return undefined
    }
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 0) {
        throw new CliError(`--monthly-cap takes whole dollars (e.g. 100), not "${raw}".`, EXIT_USAGE)
    }
    return value
}

export function describeAutoTopUp(usage: UsageSummaryData["usageSummary"]): string {
    const cap =
        usage.autoTopUpMonthlyCapUsd !== undefined
            ? `, at most $${usage.autoTopUpMonthlyCapUsd} a month ($${(usage.autoTopUpChargedThisMonthUsd ?? 0).toFixed(2)} so far this month)`
            : ""
    if (usage.autoTopUpEnabled) {
        return usage.hasSavedPaymentMethod
            ? `on ($${usage.autoTopUpAmountUsd} when the balance dips under $${usage.autoTopUpThresholdUsd}${cap})`
            : "on, but no card is saved yet — it arms after the next completed checkout (`spaceboy topup`)"
    }
    if (usage.autoTopUpFailed) {
        return "off (the last automatic charge was declined) — re-enable with `spaceboy topup --auto on`"
    }
    return "off — enable with `spaceboy topup --auto on`"
}

/**
 * Watches for the checkout's credit: a TOPUP ledger entry that wasn't there
 * before the link was minted. Balance deltas are deliberately not the signal
 * (concurrent builds debit while we wait).
 */
async function waitForTopUp(
    accountId: string,
    baselineTopUpIds: Set<string>,
    timeoutMinutes: number,
    json: boolean,
): Promise<void> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    while (Date.now() < deadline) {
        await sleep(pollIntervalMs)
        let usage: UsageTopUpWatchData["usageSummary"]
        try {
            usage = (
                await graphqlRequest<UsageTopUpWatchData>(usageTopUpWatchQuery, {
                    input: { accountId },
                })
            ).usageSummary
        } catch {
            // Transient poll failures never abort the watch.
            continue
        }
        const landed = usage.recentEntries.find(
            (entry) => entry.entryType === "TOPUP" && !baselineTopUpIds.has(entry.id),
        )
        if (landed) {
            const balanceUsd = usage.creditBalanceUsd + usage.planCreditBalanceUsd
            if (json) {
                printJsonLine({
                    event: "credited",
                    creditedUsd: landed.amountUsd,
                    balanceUsd,
                })
            } else {
                printSuccess(
                    `Credits applied — $${balanceUsd.toFixed(2)} available. You're good to go.`,
                )
            }
            return
        }
    }
    throw new CliError(
        `Checkout wasn't completed within ${timeoutMinutes} minutes. The link stays valid — ` +
            "credits apply automatically whenever it completes.",
        EXIT_FAILURE,
    )
}

function describeOffering(offering: BuyableOffering): string {
    return offering === "SITE"
        ? "a published-site slot"
        : offering === "APP"
          ? "a published-app slot"
          : "the Enterprise unlock"
}

/**
 * Watches for the checkout's purchase to land: Business flips planCode,
 * site/app purchases increment the paid quantity past its pre-checkout
 * baseline.
 */
async function waitForPurchase(
    baseline: GqlAccount,
    offering: BuyableOffering,
    timeoutMinutes: number,
    json: boolean,
    projectId?: string,
): Promise<void> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    while (Date.now() < deadline) {
        await sleep(pollIntervalMs)
        if (projectId !== undefined) {
            // A per-project purchase is a project subscription, not a change
            // to the organization's pooled quantities: it has landed when
            // publishing this project needs nothing more.
            let shape: ProjectDeployShapeData
            try {
                shape = await graphqlRequest<ProjectDeployShapeData>(projectDeployShapeQuery, {
                    input: { projectId },
                })
            } catch {
                continue
            }
            if (shape.projectDeployShape.publishPurchaseOffering === null) {
                if (json) {
                    printJsonLine({ event: "purchased", offering, projectId })
                } else {
                    printSuccess(`Project ${projectId} is covered: ${describeOffering(offering)} is active.`)
                }
                return
            }
            continue
        }
        let data: CurrentUserData
        try {
            data = await graphqlRequest<CurrentUserData>(currentUserQuery)
        } catch {
            continue
        }
        const account = data.currentUser.accounts.find((entry) => entry.id === baseline.id)
        if (account && purchaseLanded(baseline, account, offering)) {
            if (json) {
                printJsonLine({
                    event: "purchased",
                    offering,
                    planCode: account.planCode,
                    paidSiteQuantity: account.paidSiteQuantity,
                    paidAppQuantity: account.paidAppQuantity,
                })
            } else {
                printSuccess(`${account.name} now has ${describeOffering(offering)}.`)
            }
            return
        }
    }
    throw new CliError(
        `The purchase didn't land within ${timeoutMinutes} minutes. The link stays valid — ` +
            "it activates whenever checkout completes (check with `spaceboy billing`).",
        EXIT_FAILURE,
    )
}

function purchaseLanded(
    baseline: GqlAccount,
    account: GqlAccount,
    offering: BuyableOffering,
): boolean {
    if (offering === "BUSINESS") {
        return account.planCode === "BUSINESS" && account.billingStatus === "ACTIVE"
    }
    if (offering === "SITE") {
        return account.paidSiteQuantity > baseline.paidSiteQuantity
    }
    return account.paidAppQuantity > baseline.paidAppQuantity
}

/** `--confirm-charge 20` (whole USD); undefined when the flag is absent. */
export function parseConfirmCharge(raw: string | undefined): number | undefined {
    if (raw === undefined) {
        return undefined
    }
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 0) {
        throw new CliError(
            `--confirm-charge takes the whole-dollar monthly price you agree to (e.g. 20), not "${raw}".`,
            EXIT_USAGE,
        )
    }
    return value
}

/** `billing show` for an organization on its existing billing: unchanged output and JSON shape. */
/** Where an App Store-billed organization manages its plan (no web purchase applies to it). */
export const APPLE_BILLING_NOTE =
    "Billed through the App Store: manage or cancel it in the Spaceboy iPhone app, or in Settings > Apple ID > Subscriptions."

async function showLegacyBilling(account: GqlAccount, usage: UsageSummaryData["usageSummary"], json: boolean): Promise<void> {
    // An App Store-billed organization is offered nothing on the web.
    const apple = account.billingProvider === "APPLE"
    const offerings = apple ? [] : (await graphqlRequest<BillingOfferingsData>(billingOfferingsQuery, { accountId: account.id })).billingOfferings
    const coverage = await fetchCoverage(account.id)
    // SITE is a leftover code for the same Premium product: listed once.
    const listed = offerings.filter((offering) => offering.code !== "SITE")
    if (json) {
        printJson({
            model: "EARLIER_PLANS",
            account: {
                id: account.id,
                name: account.name,
                summary: earlierPlanSummary(account, coverage),
                projectCount: account.projectCount,
                maxProjects: account.maxProjects,
                canUseApi: account.canUseApi,
                ...(apple ? { billedThrough: "APPLE", manage: APPLE_BILLING_NOTE } : {}),
            },
            projects: coverageProjects(coverage),
            usage,
            offerings: listed,
            ...(coverage ? { coverage } : {}),
        })
        return
    }
    printLine(`${account.name}: ${earlierPlanSummary(account, coverage)}, ${account.projectCount}/${account.maxProjects} projects`)
    const balanceUsd = usage.creditBalanceUsd + usage.planCreditBalanceUsd
    printLine(
        `Credits: $${balanceUsd.toFixed(2)} available` +
            ` ($${usage.creditBalanceUsd.toFixed(2)} purchased + $${usage.planCreditBalanceUsd.toFixed(2)} plan)`,
    )
    printLine(`Auto top-up: ${describeAutoTopUp(usage)}`)
    if (coverage) {
        printLine("")
        printCoverage(coverage)
    }
    printLine("")
    if (apple) {
        printLine(APPLE_BILLING_NOTE)
        return
    }
    printTable(
        ["OFFERING", "PRICE", "DESCRIPTION"],
        listed.map((offering) => [
            offering.name + (offering.code === "BUSINESS" && account.planCode === "BUSINESS" ? " (active)" : ""),
            offering.monthlyPriceUsd === 0
                ? "free"
                : offering.monthlyPriceUsd === null || offering.monthlyPriceUsd === undefined
                  ? "price cannot be shown right now (nothing is charged without it)"
                  : `$${offering.monthlyPriceUsd}/mo (${offering.cadence})`,
            offering.description,
        ]),
    )
}

/**
 * The earlier plans in one phrase that never says "FREE plan" or "0 paid"
 * for an organization that pays for projects or holds complimentary slots.
 */
export function earlierPlanSummary(account: Pick<GqlAccount, "paidSiteQuantity" | "paidAppQuantity" | "planCode">, coverage: BillingCoverage | undefined): string {
    const paidSlots = account.paidSiteQuantity + account.paidAppQuantity
    const comps = coverage?.complimentaryAppSlots ?? 0
    const own = coverage?.projects.filter((project) => project.coveredBy === "OWN_SUBSCRIPTION").length ?? 0
    const total = coverage?.projectsMonthlyTotalUsd
    const parts: string[] = []
    if (own > 0) parts.push(`${own} project subscription${own === 1 ? "" : "s"}${typeof total === "number" && total > 0 ? ` ($${total} a month)` : ""}`)
    if (paidSlots > 0) parts.push(`${paidSlots} pooled plan slot${paidSlots === 1 ? "" : "s"}`)
    if (comps > 0) parts.push(`${comps} complimentary slot${comps === 1 ? "" : "s"}`)
    if (account.planCode === "BUSINESS" || coverage?.complimentaryEnterprise) parts.push(coverage?.complimentaryEnterprise ? "Enterprise (complimentary)" : "Enterprise")
    return parts.length > 0 ? `pays on the earlier plans (${parts.join(", ")})` : "nothing paid yet (development is free)"
}

/** Per project: what covers it, at what price, renewing when (one model, both billing kinds). */
function coverageProjects(coverage: BillingCoverage | undefined): Array<{ projectId: string; projectName: string; coveredBy: string; monthlyPriceUsd: number | null; renewsOn: string | null; detail: string; blocked: boolean }> {
    return (coverage?.projects ?? []).map((project) => ({
        projectId: project.projectId,
        projectName: project.projectName,
        coveredBy: project.coveredBy,
        monthlyPriceUsd: project.monthlyPriceUsd ?? null,
        renewsOn: project.renewsOn ?? null,
        detail: project.detail,
        blocked: project.coveredBy === "NONE",
    }))
}

/** One project's payment state, or undefined against an API that predates it. */
export async function readPaymentStatus(projectId: string): Promise<ProjectPaymentStatus | undefined> {
    try {
        return (await graphqlRequest<ProjectPaymentStatusData>(projectPaymentStatusQuery, { projectId })).projectPaymentStatus
    } catch {
        return undefined
    }
}

/** Friction 48: coverage per project, or undefined against an API that predates it. */
async function fetchCoverage(accountId: string): Promise<BillingCoverage | undefined> {
    try {
        return (await graphqlRequest<BillingCoverageData>(billingCoverageQuery, { input: { accountId } })).billingCoverage
    } catch {
        return undefined
    }
}

const coverageText: Record<BillingProjectCoverage["coveredBy"], string> = {
    OWN_SUBSCRIPTION: "own subscription",
    PUBLICATION: "published (per project)",
    POOLED_SLOT: "slot from the pool",
    FREE_TIER: "free tier",
    NONE: "NOT COVERED",
}

/**
 * One model for every plan: per project, what covers it, at what price,
 * renewing when; what is blocked on payment; the lapse sweep's dated plan.
 * Pooled plan slots are named only when the organization has any (never
 * "0 paid" beside projects that are paid for another way).
 */
export function printCoverage(coverage: BillingCoverage): void {
    const pooled = coverage.paidSiteQuantity + coverage.paidAppQuantity
    if (pooled > 0 || coverage.complimentaryAppSlots > 0) {
        printLine(
            `Pooled plan slots: ${pooled} paid${coverage.complimentaryAppSlots > 0 ? `, ${coverage.complimentaryAppSlots} complimentary` : ""}` +
                (coverage.complimentaryEnterprise ? "; Enterprise (complimentary)" : ""),
        )
    } else if (coverage.complimentaryEnterprise) {
        printLine("Enterprise (complimentary).")
    }
    if (coverage.projects.length === 0) {
        printLine("No project is paid for or has a production environment.")
        return
    }
    printTable(
        ["PROJECT", "PRODUCTION", "COVERED BY", "PER MONTH", "RENEWS", "DETAIL"],
        coverage.projects.map((project) => [
            `${project.projectName} (${project.projectId})`,
            project.servesProduction ? "serving" : "offline",
            coverageText[project.coveredBy],
            project.monthlyPriceUsd === null || project.monthlyPriceUsd === undefined ? "-" : `$${project.monthlyPriceUsd}`,
            project.renewsOn ?? "-",
            project.detail,
        ]),
    )
    const total = coverage.projectsMonthlyTotalUsd
    if (typeof total === "number" && total > 0) {
        printLine(`Project subscriptions and publications: $${total} a month.`)
    }
    const blocked = coverage.projects.filter((project) => project.coveredBy === "NONE")
    if (blocked.length > 0) {
        printLine(`Blocked on payment: ${blocked.map((project) => `${project.projectName} (\`spaceboy deploy --project ${project.projectId} --target production\`)`).join(", ")}`)
    }
    for (const action of coverage.plannedLapseActions) {
        const held = action.deletionHeldReason ? ` Deletion held: ${action.deletionHeldReason}.` : ""
        printLine(
            `Planned for ${action.deploySlug}: offline ${action.offlineTime.slice(0, 10)}, final notice ${action.finalWarningTime.slice(0, 10)}, ` +
                `data deleted no earlier than ${action.deleteNotBefore.slice(0, 10)} (${action.noticesDelivered} notice${action.noticesDelivered === 1 ? "" : "s"} delivered).${held}`,
        )
    }
}

/** Usage billing state, or undefined against an API that predates it. */
async function fetchUsageBilling(accountId: string): Promise<GqlUsageBilling | undefined> {
    try {
        return (await graphqlRequest<UsageBillingData>(usageBillingQuery, { input: { accountId } })).usageBilling
    } catch {
        return undefined
    }
}

const usageStateText: Record<GqlBillingPublishedProject["usageState"], string> = {
    OK: "",
    WARNING: "nearing its included room",
    OVER: "over its included room (still running)",
}

/**
 * An exemption's end as the exact instant in UTC ("2027-06-30 00:00 UTC"):
 * the end is exclusive, so a bare date would read as "through that day".
 */
function exemptionEndText(until: string): string {
    const parsed = new Date(until)
    if (Number.isNaN(parsed.getTime())) {
        return until
    }
    return `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`
}

/** The STATE column: a staff exemption replaces the room wording. */
export function projectRoomStateText(project: Pick<GqlBillingPublishedProject, "usageState" | "includedRoomExemptUntil">): string {
    if (project.includedRoomExemptUntil) {
        return `exempt from included-room limits until ${exemptionEndText(project.includedRoomExemptUntil)} (set by platform staff)`
    }
    return usageStateText[project.usageState]
}

function printUsageBilling(usageBilling: GqlUsageBilling): void {
    if (usageBilling.cancellationNotice) {
        printLine(usageBilling.cancellationNotice)
        printLine("")
    }
    printLine(usageBilling.priceSentence)
    printLine(`Each published project includes ${usageBilling.includedSentence}; each capacity adds the same again.`)
    if (usageBilling.status === "PAST_DUE" || usageBilling.paymentGraceEndsTime) {
        printLine(
            `Payment failed: published projects keep running until ${(usageBilling.paymentGraceEndsTime ?? "").slice(0, 10)}. Update the card: ${usageBilling.canManageBilling ? "`spaceboy billing manage`" : `an owner or admin, at ${usageBilling.actions.billingPageUrl}`}`,
        )
    } else if (!usageBilling.hasPaymentMethod) {
        printLine("No card yet: the first `spaceboy deploy --target production` prints a checkout link for a person.")
    }
    if (usageBilling.deployMinutes) {
        printLine(`Deploy minutes: ${usageBilling.deployMinutes.sentence}`)
        printLine("Spaceboy builds and deploys your project. Run your tests with your own agent or CI before you publish.")
    }
    if (usageBilling.agentChargeCeilingUsd !== undefined) {
        const used = `$${(usageBilling.agentChargesLast30DaysUsd ?? 0).toFixed(2)} used in the last 30 days`
        const limit =
            usageBilling.agentChargeCeilingUsd === null
                ? "no limit (removed by an owner)"
                : usageBilling.agentChargeCeilingUsd === 0
                  ? "none: a person approves every charge in the console"
                  : `up to $${usageBilling.agentChargeCeilingUsd} of new monthly charges per 30 days${usageBilling.agentChargeCeilingIsDefault ? " (the default)" : ""}`
        printLine(`Agent charges (API keys, this CLI included): ${limit}; ${used}. An owner changes this in the console: Billing > Agent charges.`)
    }
    printLine("")
    const published = usageBilling.publishedProjects
    if (published.length === 0) {
        printLine("Published projects: none")
    } else {
        printTable(
            ["PUBLISHED PROJECT", "CAPACITY", "PER MONTH", "ROOM USED", "STATE"],
            published.map((project) => {
                const busiest = [...project.usage].sort((a, b) => b.percent - a.percent)[0]
                return [
                    `${project.projectName} (${project.projectId})`,
                    project.capacity === 0 ? "-" : `+${project.capacity}${project.capacityRemovedAtPeriodEnd > 0 ? ` (-${project.capacityRemovedAtPeriodEnd} at period end)` : ""}`,
                    `$${project.monthlyPrice.amount}`,
                    busiest ? `${Math.round(busiest.percent)}% of included ${busiest.label.toLowerCase()}` : "-",
                    project.pausedTime ? "paused: payment overdue" : projectRoomStateText(project),
                ]
            }),
        )
        for (const project of published.filter((entry) => entry.usageState !== "OK" && !entry.includedRoomExemptUntil)) {
            printLine(`  ${project.projectName}: add capacity with \`${project.addCapacityCommand}\``)
        }
    }
    printAlwaysOn(usageBilling)
    printLine("")
    if (usageBilling.cancelsAt) {
        // Set to end: what is charged going forward, and no next invoice.
        printLine(
            `Total: $${usageBilling.monthlyTotalGoingForward?.amount ?? 0} a month from ${usageBilling.cancelsAt.slice(0, 10)} (the subscription ends then; $${usageBilling.monthlyTotal.amount} a month is paid up to that date)`,
        )
    } else {
        printLine(
            `Total: $${usageBilling.monthlyTotal.amount} a month` +
                (usageBilling.nextInvoice
                    ? `; next invoice $${usageBilling.nextInvoice.amount.toFixed(2)} on ${usageBilling.nextInvoice.date.slice(0, 10)}`
                    : ""),
        )
    }
    printLine(freeDevelopmentLine(usageBilling))
    const cards = usageBilling.savedCards ?? []
    if (cards.length > 0) {
        printLine(cards.length > 1 ? "Saved cards (managed separately):" : "Saved card:")
        for (const card of cards) {
            const described = card.last4 ? `${card.brand ?? "card"} ending ${card.last4}${card.expMonth && card.expYear ? ` (expires ${card.expMonth}/${card.expYear})` : ""}` : "a card"
            printLine(`  ${described}: pays for ${card.paysFor}. To replace it: ${card.howToReplace}`)
        }
    } else if (usageBilling.canManageBilling) {
        printLine("Card and invoices: `spaceboy billing manage`")
    }
}

/**
 * The one line `billing show` gives for the free development environment.
 * With a current server it follows the server's `freeDevelopmentAvailable`,
 * the computation a push's deploy makes (this organization's allowance and
 * the per-person cap across organizations), and names who holds each slot.
 */
export function freeDevelopmentLine(
    usageBilling: Pick<GqlUsageBilling, "freeDevelopmentEnvironmentsInUse" | "freeDevelopmentAvailable" | "freeDevelopmentOrganizationsPerPerson" | "freeDevelopmentInOtherOrganizations">,
): string {
    const free = usageBilling.freeDevelopmentEnvironmentsInUse
    const here = free.map((entry) => `in use by ${entry.projectName} (${entry.projectId})${entry.asleepSince ? `, asleep since ${entry.asleepSince.slice(0, 10)}` : ""}`)
    const elsewhere = usageBilling.freeDevelopmentInOtherOrganizations ?? []
    const elsewhereText = elsewhere.map((entry) => `${entry.organizationName}: ${entry.projectName} (${entry.projectId})`).join("; ")
    if (usageBilling.freeDevelopmentAvailable === undefined) {
        return `Free development environment: ${here.length === 0 ? "available" : here.join("; ")}`
    }
    if (usageBilling.freeDevelopmentAvailable) {
        return `Free development environment: available${elsewhere.length > 0 ? ` (you also use the free tier in other organizations: ${elsewhereText}; at most ${usageBilling.freeDevelopmentOrganizationsPerPerson ?? elsewhere.length} per person)` : ""}`
    }
    const reasons: string[] = []
    if (here.length > 0) {
        reasons.push(here.join("; "))
    }
    if (elsewhere.length >= (usageBilling.freeDevelopmentOrganizationsPerPerson ?? Number.POSITIVE_INFINITY)) {
        reasons.push(`one person can use the free tier in at most ${usageBilling.freeDevelopmentOrganizationsPerPerson} organizations, and you already do in ${elsewhereText}`)
    }
    return `Free development environment: not available (${reasons.join("; ")}). A development deploy here would be refused.`
}

/** Always-on (keep-warm) add-ons, when the server sends them: one line each, with the price and how to turn it off. */
export function printAlwaysOn(usageBilling: Pick<GqlUsageBilling, "alwaysOn" | "alwaysOnPrice">): void {
    const environments = usageBilling.alwaysOn ?? []
    if (environments.length === 0) {
        if (usageBilling.alwaysOnPrice) {
            printLine(`Always-on functions: none ($${usageBilling.alwaysOnPrice.amount} a month each; \`spaceboy environments keep-warm production --help\`)`)
        }
        return
    }
    printLine("Always-on functions (kept warm, on this subscription):")
    for (const environment of environments) {
        printLine(
            `  ${environment.projectName} (${environment.projectId}): ${environment.functions.join(", ")}, ${environment.monthlyPrice ? `$${environment.monthlyPrice.amount} a month` : "price cannot be shown right now"}. Off: \`${environment.turnOffCommand}\``,
        )
    }
}

/** The second card an organization may have, out of the portal's reach (one customer per organization is planned). */
const TOP_UP_CARD_NOTE =
    "The card for credit top-ups (automatic top-up and `spaceboy topup --charge`) is managed separately: this portal does not reach it. To replace it, complete one top-up checkout (`spaceboy topup <amount>`)."

function printCheckout(priceUsd: number | null, url: string, status?: ProjectPaymentStatus, note?: string): void {
    const what = status ? `${status.projectName} (${status.organizationName})` : "this project"
    const price = priceUsd === null ? "a monthly price (it cannot be shown right now; the card page states it)" : `$${priceUsd} a month`
    printLine(`Publishing ${what} costs ${price}, renewing monthly until cancelled. ${note ?? "A person adds a card once here:"}`)
    printLine("")
    printLine(`  ${url}`)
    printLine("")
}

/** What the server said about the link: the same one again, or a fresh one after an expired one. */
function linkNote(result: PublishProjectData["publishProject"]): string | undefined {
    if (result.checkoutReused) {
        return "The card link for it is still open (the same one as before):"
    }
    if (result.checkoutReplacedExpired) {
        return "The earlier card link expired unpaid, so this is a new one:"
    }
    return undefined
}

/** The `payment_required` event's fields (docs/billing-refusals.md), one shape for every command. */
export function paymentRequiredFields(
    projectId: string,
    amountUsd: number | null | undefined,
    checkoutUrl: string,
    status: ProjectPaymentStatus | undefined,
    expiresAt: string | null | undefined,
): Record<string, unknown> {
    return {
        projectId,
        ...(status ? { projectName: status.projectName, organizationId: status.organizationId, organizationName: status.organizationName } : {}),
        amountUsd: amountUsd ?? null,
        currency: "usd",
        interval: "month",
        renews: "monthly until cancelled",
        checkoutUrl,
        ...(expiresAt ? { expiresAt } : {}),
    }
}

function parseCount(raw: string): number {
    const count = Number(raw)
    if (!Number.isInteger(count) || count < 1) {
        throw new CliError(`--count takes a whole number of at least 1, not "${raw}".`, EXIT_USAGE)
    }
    return count
}

function reportProject(usageBilling: GqlUsageBilling, projectId: string, json: boolean, headline: string): void {
    const project = usageBilling.publishedProjects.find((entry) => entry.projectId === projectId)
    if (json) {
        printJson({ project: project ?? null, monthlyTotal: usageBilling.monthlyTotal })
        return
    }
    printSuccess(
        project
            ? `${headline}: ${project.projectName} now has ${project.capacity} extra capacity, $${project.monthlyPrice.amount} a month.`
            : headline,
    )
}

/** How often a payment wait says it is still waiting (agent-flow standard: at least every 30 s). */
export const PAYMENT_HEARTBEAT_MS = 30_000

/** The one receipt line a confirmed payment prints. */
export function receiptLine(status: ProjectPaymentStatus): string {
    const price = status.monthlyPriceUsd === null ? "its monthly price" : `$${status.monthlyPriceUsd} a month`
    const renews = status.renewsOn ? `, renews on ${status.renewsOn}` : ", renews monthly"
    const what = status.coveredBy === "SUBSCRIPTION" ? "its own subscription" : status.coveredBy === "PUBLICATION" ? "published" : "covered"
    return `Paid: ${status.projectName} (${status.projectId}) in ${status.organizationName} (${status.organizationId}), ${what}, ${price}${renews}.`
}

/** The receipt as data: the `paid` event's fields. */
export function receiptEvent(status: ProjectPaymentStatus): Record<string, unknown> {
    return {
        projectId: status.projectId,
        projectName: status.projectName,
        organizationId: status.organizationId,
        organizationName: status.organizationName,
        monthlyUsd: status.monthlyPriceUsd,
        renewsOn: status.renewsOn,
        coveredBy: status.coveredBy,
    }
}

/**
 * Waits until the payment provider CONFIRMS this project is paid for (the
 * server reconciles the pending checkout with the provider on each poll,
 * so a late webhook never strands it). Ends "paid" only on PAID; "cannot
 * tell yet" keeps waiting (bounded); not completed in time exits 6 with
 * whether the link is still valid. Prints a heartbeat at least every 30 s
 * (`{"event":"waiting","remaining_s":…}` with --json). Re-attachable:
 * `spaceboy billing wait --project <id>` resumes the same pending checkout.
 * Used by `deploy --target production`, `billing publish --wait` and
 * `billing wait`.
 */
export async function waitForProjectCovered(
    projectId: string,
    timeoutMinutes: number,
    json: boolean,
    options: { pollMs?: number; heartbeatMs?: number } = {},
): Promise<ProjectPaymentStatus> {
    // SPACEBOY_PAYMENT_POLL_MS / _HEARTBEAT_MS: tests and fakes only (never above the standard's 30 s).
    const pollMs = options.pollMs ?? envMs("SPACEBOY_PAYMENT_POLL_MS", pollIntervalMs)
    const heartbeatMs = Math.min(PAYMENT_HEARTBEAT_MS, options.heartbeatMs ?? envMs("SPACEBOY_PAYMENT_HEARTBEAT_MS", PAYMENT_HEARTBEAT_MS))
    const deadline = Date.now() + timeoutMinutes * 60_000
    let lastBeat = Date.now()
    let last: ProjectPaymentStatus | undefined
    while (Date.now() < deadline) {
        try {
            last = (await graphqlRequest<ProjectPaymentStatusData>(projectPaymentStatusQuery, { projectId })).projectPaymentStatus
        } catch {
            last = undefined
        }
        if (last?.state === "PAID") {
            if (json) {
                printJsonLine({ event: "paid", ...receiptEvent(last) })
            } else {
                printSuccess(receiptLine(last))
            }
            return last
        }
        if (last?.state === "NOT_REQUIRED") {
            if (json) {
                printJsonLine({ event: "not_required", projectId, detail: last.detail })
            } else {
                printSuccess(`Nothing to pay for ${last.projectName}: ${last.detail}`)
            }
            return last
        }
        if (Date.now() - lastBeat >= heartbeatMs) {
            lastBeat = Date.now()
            const remaining = Math.max(0, Math.round((deadline - Date.now()) / 1000))
            if (json) {
                printJsonLine({ event: "waiting", projectId, state: last?.state ?? "UNKNOWN", remaining_s: remaining, ...(last?.checkoutExpiresAt ? { expiresAt: last.checkoutExpiresAt } : {}) })
            } else {
                printDiagnostic(`Still waiting for payment (${Math.ceil(remaining / 60)} min left${last?.state === "UNKNOWN" || !last ? "; cannot tell yet" : ""}).`)
            }
        }
        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())))
    }
    const link = last?.checkoutUrl
        ? ` The link stays valid until ${last.checkoutExpiresAt ?? "it expires"} unless a link is made for another project: ${last.checkoutUrl}`
        : ""
    throw new CliError(
        `Payment for ${projectId} was not confirmed within ${timeoutMinutes} minutes (${last?.state ?? "UNKNOWN"}); nothing was charged or deployed.${link} ` +
            `Re-attach with \`spaceboy billing wait --project ${projectId}\`.`,
        EXIT_PAYMENT_TIMEOUT,
        "PAYMENT_TIMEOUT",
        { kind: "run_command", value: `spaceboy billing wait --project ${projectId}` },
        { state: last?.state ?? "UNKNOWN", ...(last?.checkoutUrl ? { checkoutUrl: last.checkoutUrl, expiresAt: last.checkoutExpiresAt } : {}) },
    )
}

function parseAutoState(value: string | undefined): boolean | undefined {
    if (value === undefined) {
        return undefined
    }
    const normalized = value.toLowerCase()
    if (normalized === "on") {
        return true
    }
    if (normalized === "off") {
        return false
    }
    throw new CliError(`--auto takes "on" or "off", not "${value}".`, EXIT_USAGE)
}

function parseTimeoutMinutes(value: string): number {
    const minutes = Number.parseFloat(value)
    if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new CliError(`--timeout takes a positive number of minutes, not "${value}".`, EXIT_USAGE)
    }
    return minutes
}

function envMs(name: string, fallback: number): number {
    const value = Number(process.env[name] ?? "")
    return Number.isFinite(value) && value > 0 ? value : fallback
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/** What app builds may spend (paid-in credit); undefined from a server without the field. */
async function fetchBuildCredits(accountId: string): Promise<number | undefined> {
    try {
        const data = await graphqlRequest<UsageBuildCreditsData>(usageBuildCreditsQuery, { input: { accountId } })
        const value = data.usageSummary.buildCreditsUsd
        return typeof value === "number" ? value : undefined
    } catch {
        return undefined
    }
}
