import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    AddCustomDomainData,
    CheckCustomDomainData,
    CustomDomainsData,
    GqlCustomDomain,
    RemoveCustomDomainData,
    SetPrimaryCustomDomainData,
    addCustomDomainMutation,
    checkCustomDomainMutation,
    customDomainsQuery,
    removeCustomDomainMutation,
    setPrimaryCustomDomainMutation,
} from "../operations.js"
import { readProjectLink, requireProjectId } from "../projectLink.js"
import { withPublicationHint } from "../publication.js"
import {
    formatInstant,
    printDiagnostic,
    printJson,
    printLine,
    printSuccess,
    printTable,
} from "../output.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

const pollIntervalMs = 5_000
const defaultTimeoutMinutes = 30

export function registerDomainsCommands(program: Command): void {
    const domains = program
        .command("domains")
        .description(
            "Serve a deployed environment from a domain you own (needs a published project: `spaceboy billing publish`, and a deployed environment)",
        )

    domains
        .command("list")
        .description("List custom domains and the environments they can be linked to")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const data = await fetchCustomDomains(account.id)
            if (json) {
                printJson(data.customDomains)
                return
            }
            if (data.customDomains.domains.length === 0) {
                printDiagnostic(
                    "No custom domains yet. Link one with `spaceboy domains add <hostname> --project <projectId>`.",
                )
            } else {
                printDomains(data.customDomains.domains)
            }
            if (data.customDomains.linkableEnvironments.length > 0) {
                printLine("")
                printLine("Environments that can take a custom domain:")
                printTable(
                    ["PROJECT", "ENVIRONMENT", "MODE", "CURRENT URL"],
                    data.customDomains.linkableEnvironments.map((environment) => [
                        environment.projectName,
                        environment.environmentName,
                        environment.environmentMode,
                        environment.hostingUrl ?? "-",
                    ]),
                )
            }
        })

    domains
        .command("add <hostname>")
        .description("Link a domain you own to a deployed environment (needs a published project: `spaceboy billing publish`)")
        .option("--project <projectId>", "Project whose deployed environment to serve (default: the folder's `spaceboy init` link)")
        .option("--target <target>", "development or production", "production")
        .option("--env <environmentId>", "Environment id (overrides --project/--target)")
        .option(
            "--function <exportName>",
            "Serve one HTTP function instead of the site (an API domain), e.g. api__request__v1",
        )
        .option(
            "--output <name>",
            "Serve one additional web output (repobot.deploy.json webOutputs) instead of the site",
        )
        .action(
            async (
                hostname: string,
                options: {
                    project?: string
                    target: string
                    env?: string
                    function?: string
                    output?: string
                },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                if (options.function !== undefined && options.output !== undefined) {
                    throw new CliError("Pass --function or --output, not both.", EXIT_USAGE)
                }
                const domainTarget =
                    options.function !== undefined
                        ? { targetKind: "FUNCTION", targetName: options.function }
                        : options.output !== undefined
                          ? { targetKind: "WEB_OUTPUT", targetName: options.output }
                          : {}
                const account = await resolveAccount()
                const environmentId =
                    options.env ??
                    (await resolveLinkableEnvironmentId(
                        account.id,
                        options.project,
                        options.target,
                    ))
                const data = await withPublicationHint("Custom domains", options.project ?? readProjectLink(), () =>
                    graphqlRequest<AddCustomDomainData>(addCustomDomainMutation, {
                        input: {
                            accountId: account.id,
                            environmentId,
                            hostname,
                            idempotencyKey: newIdempotencyKey(),
                            ...domainTarget,
                        },
                    }),
                )
                const domain = data.userDidAddCustomDomain
                if (json) {
                    printJson(domain)
                } else {
                    printDomains([domain])
                }
                printSuccess(
                    `${domain.hostname} is linked to ${domain.projectName}/${domain.environmentName} and waiting for DNS.`,
                )
                printDnsInstructions(domain)
                printDiagnostic(
                    `Then run: spaceboy domains check ${domain.hostname} --wait`,
                )
            },
        )

    domains
        .command("check <hostname>")
        .description("Re-check a domain's DNS and certificate status")
        .option("--wait", "Poll until the domain is ACTIVE (or fails)")
        .option(
            "--timeout <minutes>",
            "How long --wait polls before failing",
            String(defaultTimeoutMinutes),
        )
        .action(async (hostname: string, options: { wait?: boolean; timeout: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const existing = await findDomainByHostname(account.id, hostname)
            let domain = await checkDomain(account.id, existing.id)
            if (options.wait) {
                domain = await waitForDomain(account.id, domain, Number(options.timeout))
            }
            if (json) {
                printJson(domain)
            } else {
                printDomains([domain])
            }
            reportDomainStatus(domain)
            if (domain.status === "ERROR") {
                throw new CliError(
                    domain.errorMessage ?? "Domain setup failed.",
                    EXIT_FAILURE,
                )
            }
        })

    domains
        .command("primary <hostname>")
        .description(
            "Make a linked site domain the primary one: the host app links (emails, share cards, OAuth redirects) are built on",
        )
        .option("--project <projectId>", "Project the domain belongs to (checked against the domain)")
        .option("--target <target>", "development or production (checked against the domain)")
        .action(async (hostname: string, options: { project?: string; target?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const existing = await findDomainByHostname(account.id, hostname)
            if (options.project !== undefined && existing.projectId !== options.project) {
                throw new CliError(
                    `${existing.hostname} is linked to project ${existing.projectId}, not ${options.project}.`,
                    EXIT_USAGE,
                )
            }
            if (
                options.target !== undefined &&
                existing.environmentName.toLowerCase() !== options.target.toLowerCase()
            ) {
                throw new CliError(
                    `${existing.hostname} serves ${existing.environmentName.toLowerCase()}, not ${options.target.toLowerCase()}.`,
                    EXIT_USAGE,
                )
            }
            if (existing.isPrimary === true) {
                if (json) {
                    printJson(existing)
                }
                printSuccess(`${existing.hostname} is already the primary domain.`)
                return
            }
            printDiagnostic(
                `Warning: links the app builds from its base URL (emails, share cards, OAuth redirects) will change to https://${existing.hostname} on the next deploy.`,
            )
            const data = await graphqlRequest<SetPrimaryCustomDomainData>(
                setPrimaryCustomDomainMutation,
                { input: { accountId: account.id, customDomainId: existing.id } },
            )
            const updated = data.userDidSetPrimaryCustomDomain
            if (json) {
                printJson(updated)
            } else {
                printDomains([updated])
            }
            printSuccess(
                `${updated.hostname} is now the primary domain of ${updated.projectName}/${updated.environmentName}.`,
            )
        })

    domains
        .command("remove <hostname>")
        .description("Unlink a custom domain and release its certificate")
        .action(async (hostname: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const existing = await findDomainByHostname(account.id, hostname)
            const data = await graphqlRequest<RemoveCustomDomainData>(
                removeCustomDomainMutation,
                { input: { accountId: account.id, customDomainId: existing.id } },
            )
            const removed = data.userDidRemoveCustomDomain
            if (json) {
                printJson(removed)
            } else {
                printLine(`${removed.hostname}: removed`)
            }
            printSuccess(
                `${removed.hostname} no longer serves ${removed.projectName}/${removed.environmentName}. ` +
                    "Its TLS certificate and routing were released; you can also delete the DNS records you published.",
            )
        })
}

async function fetchCustomDomains(accountId: string): Promise<CustomDomainsData> {
    return graphqlRequest<CustomDomainsData>(customDomainsQuery, {
        input: { accountId },
    })
}

/**
 * Picks the environment a new domain should serve from the API's
 * linkable-environments list (deployed, READY, Repobot-hosted), so failures
 * name the real prerequisite instead of a generic id error.
 */
async function resolveLinkableEnvironmentId(
    accountId: string,
    projectId: string | undefined,
    rawTarget: string,
): Promise<string> {
    projectId = requireProjectId(projectId, undefined, "--env <environmentId>")
    const target = rawTarget.toUpperCase()
    if (target !== "DEVELOPMENT" && target !== "PRODUCTION") {
        throw new CliError(
            `Unknown target "${rawTarget}". Use development or production.`,
            EXIT_USAGE,
        )
    }
    const data = await fetchCustomDomains(accountId)
    const projectEnvironments = data.customDomains.linkableEnvironments.filter(
        (environment) => environment.projectId === projectId,
    )
    const match = projectEnvironments.find(
        (environment) => environment.environmentMode === target,
    )
    if (match) {
        return match.environmentId
    }
    if (projectEnvironments.length > 0) {
        const available = projectEnvironments
            .map((environment) => environment.environmentMode.toLowerCase())
            .join(", ")
        throw new CliError(
            `This project has no ${target.toLowerCase()} environment ready for a custom domain ` +
                `(available: ${available}). Deploy to ${target.toLowerCase()} first, or pass --target.`,
            EXIT_FAILURE,
        )
    }
    throw new CliError(
        "This project has no deployed environment that can take a custom domain. " +
            "Deploy it first (`spaceboy deploy --project ...`), then retry.",
        EXIT_FAILURE,
    )
}

async function findDomainByHostname(
    accountId: string,
    hostname: string,
): Promise<GqlCustomDomain> {
    const normalized = hostname.trim().toLowerCase().replace(/\.$/, "")
    const data = await fetchCustomDomains(accountId)
    const domain = data.customDomains.domains.find((entry) => entry.hostname === normalized)
    if (!domain) {
        throw new CliError(
            `No custom domain "${normalized}" is linked in this organization. ` +
                "See `spaceboy domains list`.",
            EXIT_FAILURE,
        )
    }
    return domain
}

async function checkDomain(accountId: string, customDomainId: string): Promise<GqlCustomDomain> {
    const data = await graphqlRequest<CheckCustomDomainData>(checkCustomDomainMutation, {
        input: { accountId, customDomainId },
    })
    return data.userDidCheckCustomDomain
}

/**
 * Polls the check mutation until the domain reaches ACTIVE or ERROR. Each
 * status transition is logged once, with the DNS record the caller still
 * needs while verification or traffic DNS is pending.
 */
async function waitForDomain(
    accountId: string,
    domain: GqlCustomDomain,
    timeoutMinutes: number,
): Promise<GqlCustomDomain> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    let lastStatus: string | null = null
    for (;;) {
        if (domain.status !== lastStatus) {
            lastStatus = domain.status
            printDiagnostic(`${domain.hostname}: ${domain.status}`)
            if (domain.status === "PENDING_VERIFICATION" || domain.status === "PENDING_DNS") {
                printDnsInstructions(domain)
            }
        }
        if (domain.status === "ACTIVE" || domain.status === "ERROR") {
            return domain
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `${domain.hostname} did not become active within ${timeoutMinutes} minutes ` +
                    `(status ${domain.status}). DNS changes can take a while to propagate; ` +
                    "re-run `spaceboy domains check` later — pending domains are also re-checked automatically.",
            )
        }
        await sleep(pollIntervalMs)
        domain = await checkDomain(accountId, domain.id)
    }
}

/**
 * The two records the caller must publish at their DNS provider, filtered to
 * what is still missing for this domain.
 */
function printDnsInstructions(domain: GqlCustomDomain): void {
    printDiagnostic("")
    printDiagnostic(`Publish these DNS records for ${domain.hostname}:`)
    if (!domain.dnsVerified) {
        printDiagnostic("  1. Ownership verification (required before anything is served):")
        printDiagnostic(`     TXT   ${domain.verificationRecordName}   "${domain.verificationRecordValue}"`)
    }
    printDiagnostic(
        `  ${domain.dnsVerified ? "1" : "2"}. Point traffic at Spaceboy (pick one):`,
    )
    if (domain.platformHostname) {
        printDiagnostic(`     CNAME ${domain.hostname} -> ${domain.platformHostname}   (subdomains)`)
    }
    if (domain.lbIpAddress) {
        printDiagnostic(`     A     ${domain.hostname} -> ${domain.lbIpAddress}   (apex domains)`)
    }
    printDiagnostic("")
}

function reportDomainStatus(domain: GqlCustomDomain): void {
    switch (domain.status) {
        case "ACTIVE":
            printSuccess(`${domain.hostname} is live and serving ${domain.projectName}/${domain.environmentName}.`)
            return
        case "PENDING_VERIFICATION":
            printDiagnostic("Ownership is not verified yet: the verification TXT record was not found.")
            printDnsInstructions(domain)
            return
        case "PENDING_DNS":
            printDiagnostic("Ownership verified. Waiting for the domain's DNS to point at Spaceboy.")
            printDnsInstructions(domain)
            return
        case "PROVISIONING_CERTIFICATE":
            printDiagnostic(
                "DNS resolves to Spaceboy; the TLS certificate is provisioning. " +
                    "This usually completes within minutes — re-check shortly.",
            )
            return
        case "ERROR":
            return
    }
}

function printDomains(domains: GqlCustomDomain[]): void {
    printTable(
        ["HOSTNAME", "PROJECT", "ENVIRONMENT", "SERVES", "PRIMARY", "STATUS", "CHECKED"],
        domains.map((domain) => [
            domain.hostname,
            domain.projectName,
            domain.environmentName,
            describeTarget(domain),
            domain.isPrimary ? "primary" : "-",
            domain.status,
            formatInstant(domain.lastCheckedAt),
        ]),
    )
}

/** "site", "function api__request__v1", or "output ops" (older servers omit the target: site). */
function describeTarget(domain: GqlCustomDomain): string {
    if (domain.targetKind === "FUNCTION") {
        return `function ${domain.targetName ?? "?"}`
    }
    if (domain.targetKind === "WEB_OUTPUT") {
        return `output ${domain.targetName ?? "?"}`
    }
    return "site"
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
