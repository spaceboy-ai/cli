import { randomUUID } from "node:crypto"
import { graphqlRequest } from "./client.js"
import { CliError, EXIT_USAGE } from "./errors.js"
import {
    CurrentUserData,
    EnvironmentsData,
    GqlAccount,
    GqlEnvironment,
    currentUserQuery,
    environmentsQuery,
} from "./operations.js"

export function newIdempotencyKey(): string {
    return randomUUID()
}

/** The org requests run against: X-Repobot-Account override or key default. */
export async function resolveAccount(): Promise<GqlAccount> {
    const data = await graphqlRequest<CurrentUserData>(currentUserQuery)
    const account = data.currentUser.currentAccount
    if (!account) {
        throw new CliError(
            "No active organization. Run `spaceboy orgs list` and `spaceboy orgs use <accountId>`.",
        )
    }
    return account
}

/**
 * Finds the environment a command targets: --env wins, otherwise the
 * project's environment with the requested mode (default SANDBOX, which
 * every project has).
 */
export async function resolveEnvironment(options: {
    environmentId?: string
    projectId?: string
    mode?: string
}): Promise<GqlEnvironment> {
    if (options.environmentId) {
        return { id: options.environmentId } as GqlEnvironment
    }
    if (!options.projectId) {
        throw new CliError("Pass --project <projectId> (or --env <environmentId>).", EXIT_USAGE)
    }
    const mode = (options.mode ?? "SANDBOX").toUpperCase()
    if (mode !== "SANDBOX" && mode !== "DEVELOPMENT" && mode !== "PRODUCTION") {
        throw new CliError(
            `Unknown environment mode "${options.mode}". Use sandbox, development, or production.`,
            EXIT_USAGE,
        )
    }
    const data = await graphqlRequest<EnvironmentsData>(environmentsQuery, {
        input: {
            connection: {
                pagination: { first: 50 },
                sort: [{ fieldName: "name", direction: "asc" }],
            },
            filters: { projectId: options.projectId },
        },
    })
    const environments = data.environments.nodes.filter((env) => env.mode === mode)
    const environment = environments.find((env) => env.isDefault) ?? environments[0]
    if (!environment) {
        throw new CliError(
            `Project ${options.projectId} has no ${mode.toLowerCase()} environment yet.`,
        )
    }
    return environment
}

/**
 * `--org <name|id>`: an alias for the account selector (`SPACEBOY_ACCOUNT`),
 * for this one command only. Takes an organization id, or its name or slug
 * (case-insensitive) among the organizations you belong to. Everything the
 * command does afterwards, including the calls `start` makes, runs in it.
 */
export async function applyOrgOption(ref: string | undefined): Promise<void> {
    if (ref === undefined || ref.trim() === "") {
        return
    }
    const wanted = ref.trim()
    const accounts = (await graphqlRequest<CurrentUserData>(currentUserQuery)).currentUser.accounts
    const lower = wanted.toLowerCase()
    const matches = accounts.some((account) => account.id === wanted)
        ? accounts.filter((account) => account.id === wanted)
        : accounts.filter((account) => account.name.toLowerCase() === lower || account.slug?.toLowerCase() === lower)
    if (matches.length !== 1) {
        const listing = accounts.map((account) => `${account.name} (${account.id})`).join(", ")
        throw new CliError(
            matches.length === 0
                ? `No organization "${wanted}" among yours. Yours: ${listing || "none"}.`
                : `More than one organization is named "${wanted}"; pass its id: ${matches.map((account) => account.id).join(", ")}.`,
            EXIT_USAGE,
        )
    }
    process.env["SPACEBOY_ACCOUNT"] = matches[0]!.id
}
