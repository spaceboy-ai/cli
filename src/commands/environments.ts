import { Command } from "commander"
import { graphqlRequest, UsageBillingRefusal, usageBillingRefusalOf } from "../client.js"
import { dashboardUrl } from "../config.js"
import { resolveDeployedEnvironmentId } from "../deployedEnvironment.js"
import { CliError, EXIT_PAYMENT_TIMEOUT, EXIT_USAGE } from "../errors.js"
import {
    CreateBillingPortalSessionData,
    createBillingPortalSessionMutation,
    EnvironmentInfrastructureData,
    environmentInfrastructureQuery,
    EnvironmentIosBundleIdData,
    environmentIosBundleIdQuery,
    EnvironmentKeepWarmData,
    environmentKeepWarmQuery,
    EnvironmentWorkerData,
    environmentWorkerQuery,
    GqlEnvironmentIosBundleId,
    GqlEnvironmentKeepWarm,
    GqlEnvironmentWorker,
    GqlProjectEnvironmentSummary,
    ProjectEnvironmentsData,
    projectEnvironmentsQuery,
    SetEnvironmentIosBundleIdData,
    setEnvironmentIosBundleIdMutation,
    SetEnvironmentKeepWarmData,
    setEnvironmentKeepWarmMutation,
    SetEnvironmentWorkerData,
    setEnvironmentWorkerMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printJsonLine, printLine, printSuccess, printTable } from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { resolveAccount } from "../resolve.js"
import { parseConfirmCharge } from "./billing.js"
import { authUrlOf } from "./deploy.js"

/**
 * `spaceboy environments list`: the ids every `--environment` flag takes,
 * with each environment's target, address and status. Development
 * environments are per member; `isMine` marks the caller's own.
 */
export function registerEnvironmentsCommands(program: Command): void {
    const environments = program
        .command("environments")
        .alias("envs")
        .description("List a project's deployable environments (id, name, target, URL, status): the ids --environment takes")

    environments
        .command("list", { isDefault: true })
        .description("List the project's development and production environments")
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .action(async (options: { project?: string }) => {
            const projectId = requireProjectId(options.project)
            const json = program.opts<{ json?: boolean }>().json === true
            const list = await withEndpoints(await listProjectEnvironments(projectId))
            if (json) {
                printJson(list)
                return
            }
            if (list.length === 0) {
                printDiagnostic(
                    `No deployable environment yet. Deploy development first: spaceboy deploy --project ${projectId} (or set a secret with --environment development, which creates yours).`,
                )
                return
            }
            printTable(
                ["ID", "NAME", "TARGET", "URL", "STATUS"],
                list.map((environment) => [
                    environment.id,
                    `${environment.name}${environment.isMine ? " (yours)" : ""}`,
                    environment.target.toLowerCase(),
                    environment.url ?? "-",
                    environment.status,
                ]),
            )
            for (const environment of list) {
                printLine("")
                printLine(`${environment.name} (${environment.id})`)
                printLine(`  GraphQL: ${environment.graphqlUrl ?? "- (no backend deployed yet)"}`)
                printLine(`  Auth:    ${environment.authUrl ?? "-"}`)
            }
        })

    environments
        .command("keep-warm [environment]")
        .description(
            "Show or set always-on (keep-warm) for a production environment: named functions keep one instance running, so the first request after a quiet spell does not wait for a cold start. Billed per function a month on the organization's subscription (needs --confirm-charge equal to the amount quoted; owner or admin)",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--functions <names>", "Comma-separated exported function names to keep warm (at most 2), e.g. graphql__request__api")
        .option("--off", "Turn keep-warm off: every function scales to zero again (the rest of the billing period is credited)")
        .option("--confirm-charge <usd>", "the added monthly amount you agree to (must equal the quote; otherwise nothing is charged, exit 4); then a person approves the charge at the one link this prints, and the command waits and carries on")
        .option("--no-wait", "with no card on file: print the card link and exit 4 instead of waiting for it")
        .option("--timeout <minutes>", "how long to wait for a card when none is on file", "30")
        .addHelpText(
            "after",
            [
                "",
                "Backends scale to zero when idle. The first request after a quiet spell (about 15 minutes or more)",
                "starts an instance: often 5–11 s for the GraphQL API. Always-on holds one instance of each named",
                "function, on production of a published project only (development always scales to zero). It is",
                "applied to the deployed functions at once (no deploy needed), and billing starts only once they are",
                "warm; --off returns them to zero at once, then credits. Names must be functions of the production",
                "deploy (a wrong name is refused with the list). Default: off for every project.",
                "",
                "The kept-warm instance does not use the project's included backend time (this line pays for it);",
                "when traffic needs more instances than the warm one, their time counts as usual. A minimum instance",
                "count set any other way (for example in the cloud console) counts in full.",
                "",
                "The price comes from the server (`spaceboy environments keep-warm production` shows it). Without",
                "--confirm-charge the command states the amount and charges nothing (exit 4, CHARGE_CONFIRMATION_REQUIRED).",
                "With no card on the subscription it prints the one card-portal link and waits; once a card is saved it",
                "continues by itself (heartbeat every 30 s; exit 6 on timeout, nothing charged).",
                "",
                "Examples:",
                "  spaceboy environments keep-warm production",
                "  spaceboy environments keep-warm production --functions graphql__request__api --confirm-charge <amount quoted>",
                "  spaceboy environments keep-warm production --off",
            ].join("\n"),
        )
        .action(
            async (
                environmentRef: string | undefined,
                options: { project?: string; functions?: string; off?: boolean; confirmCharge?: string; wait: boolean; timeout: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                if (options.off === true && options.functions !== undefined) {
                    throw new CliError("Pass either --functions or --off, not both.", EXIT_USAGE)
                }
                const confirmChargeUsd = parseConfirmCharge(options.confirmCharge)
                const timeoutMinutes = Number.parseFloat(options.timeout)
                if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
                    throw new CliError(`--timeout takes a positive number of minutes, not "${options.timeout}".`, EXIT_USAGE)
                }
                const account = await resolveAccount()
                const environmentId = await resolveDeployedEnvironmentId({
                    project: options.project,
                    target: "production",
                    environment: environmentRef ?? "production",
                })
                if (options.off !== true && options.functions === undefined) {
                    const status = (
                        await graphqlRequest<EnvironmentKeepWarmData>(environmentKeepWarmQuery, {
                            input: { accountId: account.id, environmentId },
                        })
                    ).environmentKeepWarm
                    printKeepWarm(status, json)
                    return
                }
                const functions =
                    options.off === true
                        ? []
                        : (options.functions ?? "")
                              .split(",")
                              .map((name) => name.trim())
                              .filter((name) => name.length > 0)
                if (options.off !== true && functions.length === 0) {
                    throw new CliError("--functions needs at least one function name (or use --off).", EXIT_USAGE)
                }
                const set = async (): Promise<GqlEnvironmentKeepWarm> =>
                    (
                        await graphqlRequest<SetEnvironmentKeepWarmData>(setEnvironmentKeepWarmMutation, {
                            input: {
                                accountId: account.id,
                                environmentId,
                                functions,
                                ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}),
                            },
                        })
                    ).userDidSetEnvironmentKeepWarm
                let status: GqlEnvironmentKeepWarm
                try {
                    status = await set()
                } catch (error) {
                    const refusal = usageBillingRefusalOf(error)
                    if (refusal?.code !== "PAYMENT_METHOD_REQUIRED" || !options.wait) {
                        throw error
                    }
                    status = await waitForCardThenSet(account.id, refusal, set, timeoutMinutes, json)
                    printKeepWarm(status, json, true)
                    return
                }
                printKeepWarm(status, json)
            },
        )

    environments
        .command("ios-bundle-id [environment]")
        .description(
            "Show or set the iOS bundle ID an environment's backend accepts native Sign in with Apple from and sends iPhone push to (default: the assigned com.spaceboy.<slug>; owner or admin, or the member whose development environment it is)",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--set <bundleId>", "Your app's bundle ID as in Xcode (Signing & Capabilities), e.g. com.example.fieldnotes")
        .option("--clear", "Go back to the Spaceboy-assigned ID (what hosted iOS builds sign with)")
        .option(
            "--confirm-team-change",
            "Production: allow an ID in another Apple team than the current one (every Sign in with Apple user gets a new Apple identity)",
        )
        .option(
            "--allow-app-changes",
            "Let hosted iOS builds change your own app on Apple: turn on Push Notifications and open the public TestFlight link (off by default)",
        )
        .option("--no-allow-app-changes", "Hosted iOS builds change nothing on your own app on Apple and upload for internal testers only")
        .addHelpText(
            "after",
            [
                "",
                "The deployed backend checks native Sign in with Apple identity tokens against this ID and sends",
                "iPhone push with it as the APNs topic. Hosted iOS builds sign with it too. Set it when you build",
                "the app on your own Mac under your own bundle ID; it must belong to the same Apple team as the",
                "connected Sign in with Apple and push keys (`spaceboy integrations signin apple` and",
                "`spaceboy integrations apple-push`). With an App Store Connect key connected, an ID that is not",
                "registered in its team is refused. A change applies on the next deploy of that environment.",
                "",
                "A wrong ID: the backend refuses the app's native Sign in with Apple, and Apple refuses every",
                "iPhone push (DeviceTokenNotForTopic). Device registrations are kept; fix the ID and redeploy.",
                "",
                "Hosted iOS builds of your own ID change nothing on that app on Apple unless you pass",
                "--allow-app-changes: without it they do not turn on Push Notifications and open no public TestFlight",
                "link (the build goes to internal TestFlight testers only). Any change of ID turns the opt-in off.",
                "The assigned com.spaceboy.* ID is Spaceboy's app: builds always manage it.",
                "",
                "Production: an ID in another Apple team gives every person who signed in with Apple a new Apple",
                "identity (private-relay users get new, empty accounts). When App Store Connect shows the team",
                "changes, the command refuses unless you pass --confirm-team-change.",
                "",
                "Examples:",
                "  spaceboy environments ios-bundle-id development",
                "  spaceboy environments ios-bundle-id production --set com.example.fieldnotes",
                "  spaceboy environments ios-bundle-id development --clear",
                "  spaceboy environments ios-bundle-id development --allow-app-changes",
            ].join("\n"),
        )
        .action(async (
            environmentRef: string | undefined,
            options: { project?: string; set?: string; clear?: boolean; confirmTeamChange?: boolean; allowAppChanges?: boolean },
        ) => {
            const json = program.opts<{ json?: boolean }>().json === true
            if (options.clear === true && options.set !== undefined) {
                throw new CliError("Pass either --set or --clear, not both.", EXIT_USAGE)
            }
            const account = await resolveAccount()
            const environmentId = await resolveDeployedEnvironmentId({
                project: options.project,
                target: "development",
                environment: environmentRef ?? "development",
            })
            let status: GqlEnvironmentIosBundleId
            if (options.set === undefined && options.clear !== true && options.allowAppChanges === undefined) {
                status = (
                    await graphqlRequest<EnvironmentIosBundleIdData>(environmentIosBundleIdQuery, {
                        input: { accountId: account.id, environmentId },
                    })
                ).environmentIosBundleId
            } else {
                status = (
                    await graphqlRequest<SetEnvironmentIosBundleIdData>(setEnvironmentIosBundleIdMutation, {
                        input: {
                            accountId: account.id,
                            environmentId,
                            // Only --allow-app-changes / --no-allow-app-changes: the ID is kept.
                            ...(options.clear === true ? { bundleId: null } : options.set !== undefined ? { bundleId: options.set } : {}),
                            ...(options.confirmTeamChange === true ? { confirmTeamChange: true } : {}),
                            ...(options.allowAppChanges !== undefined ? { allowAppChanges: options.allowAppChanges } : {}),
                        },
                    })
                ).userDidSetEnvironmentIosBundleId
            }
            if (json) {
                printJson(status)
                return
            }
            printLine(`iOS bundle ID: ${status.bundleId ?? "- (assigned at the first deploy)"}${status.customBundleId ? " (your own)" : " (assigned)"}`)
            printLine(status.note)
            for (const warning of status.warnings ?? []) {
                printLine(`Warning: ${warning}`)
            }
            if (status.nextCommand) {
                printSuccess(`Next: ${status.nextCommand}`)
            }
        })

    environments
        .command("worker [environment]")
        .description(
            "Show, or turn on or off, the background worker of a production environment: one always-on instance running the app's worker loop. A monthly add-on on the organization's subscription (needs --confirm-charge equal to the amount quoted; owner or admin)",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--on", "Turn the worker on (the project must be published and declare WORKER in repobot.deploy.json)")
        .option("--off", "Turn the worker off: scaled to zero at once, the rest of the billing period credited")
        .option("--confirm-charge <usd>", "the added monthly amount you agree to (must equal the quote; otherwise nothing is charged, exit 4)")
        .option("--no-wait", "with no card on file: print the card link and exit 4 instead of waiting for it")
        .option("--timeout <minutes>", "how long to wait for a card when none is on file", "30")
        .addHelpText(
            "after",
            [
                "",
                "The worker runs the loop the app registers in firebase/functions/src/Services/Worker/WorkerTasks.ts",
                "(tickers every N seconds, queue consumers) in one instance that never scales to zero: 1 vCPU,",
                "512 MiB, CPU always on, the environment's runtime settings and identity. It restarts gracefully on",
                "every deploy (the new instance takes over within about 20 s) and is restarted if /health fails.",
                "",
                "Off unless the project declares WORKER in repobot.deploy.json AND this add-on is on. Production of",
                "a published project only: development environments, free development included, never run one",
                "(the emulator runs the loop locally). Turning it on applies at once (no deploy), and billing starts",
                "only once it runs; --off scales it to zero at once, then credits the rest of the period.",
                "",
                "The price comes from the server (`spaceboy environments worker production` shows it). Without",
                "--confirm-charge the command states the amount and charges nothing (exit 4, CHARGE_CONFIRMATION_REQUIRED).",
                "With no card on the subscription it prints the one card-portal link and waits; once a card is saved it",
                "continues by itself (heartbeat every 30 s; exit 6 on timeout, nothing charged).",
                "",
                "Examples:",
                "  spaceboy environments worker production",
                "  spaceboy environments worker production --on --confirm-charge <amount quoted>",
                "  spaceboy environments worker production --off",
            ].join("\n"),
        )
        .action(
            async (
                environmentRef: string | undefined,
                options: { project?: string; on?: boolean; off?: boolean; confirmCharge?: string; wait: boolean; timeout: string },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                if (options.on === true && options.off === true) {
                    throw new CliError("Pass either --on or --off, not both.", EXIT_USAGE)
                }
                const confirmChargeUsd = parseConfirmCharge(options.confirmCharge)
                if (confirmChargeUsd !== undefined && options.on !== true) {
                    throw new CliError("--confirm-charge goes with --on.", EXIT_USAGE)
                }
                const timeoutMinutes = Number.parseFloat(options.timeout)
                if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
                    throw new CliError(`--timeout takes a positive number of minutes, not "${options.timeout}".`, EXIT_USAGE)
                }
                const account = await resolveAccount()
                const environmentId = await resolveDeployedEnvironmentId({
                    project: options.project,
                    target: "production",
                    environment: environmentRef ?? "production",
                })
                if (options.on !== true && options.off !== true) {
                    const status = (
                        await graphqlRequest<EnvironmentWorkerData>(environmentWorkerQuery, {
                            input: { accountId: account.id, environmentId },
                        })
                    ).environmentWorker
                    printWorker(status, json)
                    return
                }
                const set = async (): Promise<GqlEnvironmentWorker> =>
                    (
                        await graphqlRequest<SetEnvironmentWorkerData>(setEnvironmentWorkerMutation, {
                            input: {
                                accountId: account.id,
                                environmentId,
                                enabled: options.on === true,
                                ...(confirmChargeUsd !== undefined ? { confirmChargeUsd } : {}),
                            },
                        })
                    ).userDidSetEnvironmentWorker
                let status: GqlEnvironmentWorker
                try {
                    status = await set()
                } catch (error) {
                    const refusal = usageBillingRefusalOf(error)
                    if (refusal?.code !== "PAYMENT_METHOD_REQUIRED" || !options.wait) {
                        throw error
                    }
                    status = await waitForCardThenSet(account.id, refusal, set, timeoutMinutes, json)
                    printWorker(status, json, true)
                    return
                }
                printWorker(status, json)
            },
        )
}

function printWorker(status: GqlEnvironmentWorker, json: boolean, afterWait = false): void {
    if (json) {
        if (afterWait) {
            printJsonLine({ event: status.chargedMonthlyUsd > 0 ? "paid" : "done", ...status })
        } else {
            printJson(status)
        }
        return
    }
    if (status.receipt) {
        printSuccess(status.receipt)
    }
    printLine(
        `Worker: ${status.enabled ? "on" : "off"}; running: ${status.running === null ? "unknown" : status.running ? "yes" : "no"}; declared (WORKER): ${status.declared === null ? "unknown" : status.declared ? "yes" : "no"}`,
    )
    printLine(status.note)
    if (status.nextCommand) {
        printSuccess(`Next: ${status.nextCommand}`)
    }
}

/**
 * No card on the subscription (PAYMENT_METHOD_REQUIRED): print the one
 * card-portal link for a person, then retry the same change (the same
 * confirmed amount) until a card is saved. Nothing is charged before it is;
 * a retry that still finds no card is refused again before any charge.
 */
async function waitForCardThenSet<T>(
    accountId: string,
    refusal: UsageBillingRefusal,
    set: () => Promise<T>,
    timeoutMinutes: number,
    json: boolean,
): Promise<T> {
    let url = refusal.url ?? refusal.billingPageUrl ?? ""
    try {
        url = (
            await graphqlRequest<CreateBillingPortalSessionData>(createBillingPortalSessionMutation, {
                input: { accountId, returnUrl: `${dashboardUrl()}/organization/billing` },
            })
        ).createBillingPortalSession.url
    } catch {
        // An agent key that may not open the portal: the billing page is the person's link.
    }
    if (json) {
        printJsonLine({ event: "payment_method_required", projectId: refusal.projectId, amountUsd: refusal.amountUsd, currency: "usd", interval: "month", url })
    } else {
        printLine(`No card is saved on this organization's subscription. A person adds one here (the command continues by itself; $${refusal.amountUsd ?? "?"} a month is charged only then):`)
        printLine("")
        printLine(`  ${url}`)
        printLine("")
    }
    const pollMs = Math.min(30_000, Number(process.env.SPACEBOY_PAYMENT_POLL_MS ?? "") > 0 ? Number(process.env.SPACEBOY_PAYMENT_POLL_MS) : 10_000)
    const heartbeatMs = Math.min(30_000, Number(process.env.SPACEBOY_PAYMENT_HEARTBEAT_MS ?? "") > 0 ? Number(process.env.SPACEBOY_PAYMENT_HEARTBEAT_MS) : 30_000)
    const deadline = Date.now() + timeoutMinutes * 60_000
    let lastBeat = Date.now()
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))))
        try {
            return await set()
        } catch (error) {
            if (usageBillingRefusalOf(error)?.code !== "PAYMENT_METHOD_REQUIRED") {
                throw error
            }
        }
        if (Date.now() - lastBeat >= heartbeatMs) {
            lastBeat = Date.now()
            const remaining = Math.max(0, Math.round((deadline - Date.now()) / 1000))
            if (json) {
                printJsonLine({ event: "waiting", projectId: refusal.projectId, state: "NO_CARD", remaining_s: remaining })
            } else {
                printDiagnostic(`Still waiting for a card (${Math.ceil(remaining / 60)} min left).`)
            }
        }
    }
    throw new CliError(
        `No card was saved within ${timeoutMinutes} minutes; nothing was charged or changed. Add one (\`spaceboy billing manage\`), then run the same command again.`,
        EXIT_PAYMENT_TIMEOUT,
        "PAYMENT_TIMEOUT",
        { kind: "run_command", value: "spaceboy billing manage" },
        { state: "NO_CARD", url },
    )
}

function printKeepWarm(status: GqlEnvironmentKeepWarm, json: boolean, afterWait = false): void {
    if (json) {
        if (afterWait) {
            printJsonLine({ event: status.chargedMonthlyUsd > 0 ? "paid" : "done", ...status })
        } else {
            printJson(status)
        }
        return
    }
    if (status.receipt) {
        printSuccess(status.receipt)
    }
    printLine(status.functions.length > 0 ? `Kept warm: ${status.functions.join(", ")}` : "Keep-warm: off")
    printLine(status.note)
    if (status.nextCommand) {
        printSuccess(`Next: ${status.nextCommand}`)
    }
}

export interface EnvironmentWithEndpoints extends GqlProjectEnvironmentSummary {
    /** The environment's web address (the same as `url`). */
    siteUrl: string | null
    /** The GraphQL API a native or other client calls; null until the environment has deployed backend functions. */
    graphqlUrl: string | null
    /** The built-in sign-in service (/otp, /verify, /token ...) beside the API. */
    authUrl: string | null
}

/** Adds each environment's API and sign-in addresses (a best-effort read: a failure leaves them null). */
async function withEndpoints(list: GqlProjectEnvironmentSummary[]): Promise<EnvironmentWithEndpoints[]> {
    return Promise.all(
        list.map(async (environment) => {
            let graphqlUrl: string | null = null
            try {
                graphqlUrl =
                    (
                        await graphqlRequest<EnvironmentInfrastructureData>(environmentInfrastructureQuery, {
                            input: { environmentId: environment.id },
                        })
                    ).environmentInfrastructure?.graphqlUrl ?? null
            } catch (error) {
                // Older API or a role that may not read it: the list still prints, but say why the addresses are null.
                printDiagnostic(
                    `Could not read the GraphQL address of ${environment.name} (${environment.id}): ${error instanceof Error ? error.message : String(error)}`,
                )
            }
            return { ...environment, siteUrl: environment.url, graphqlUrl, authUrl: authUrlOf(graphqlUrl) }
        }),
    )
}

export async function listProjectEnvironments(projectId: string): Promise<GqlProjectEnvironmentSummary[]> {
    const account = await resolveAccount()
    return (
        await graphqlRequest<ProjectEnvironmentsData>(projectEnvironmentsQuery, {
            input: { accountId: account.id, projectId },
        })
    ).projectEnvironments
}

/** `development`/`dev` or `production`/`prod` (any case), else undefined (an environment id). */
export function environmentAlias(ref: string): "DEVELOPMENT" | "PRODUCTION" | undefined {
    const lower = ref.trim().toLowerCase()
    if (lower === "development" || lower === "dev") {
        return "DEVELOPMENT"
    }
    if (lower === "production" || lower === "prod") {
        return "PRODUCTION"
    }
    return undefined
}
