import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { apiEnvironment, resolveApiUrl } from "../config.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import { printDiagnostic, printJson, printLine, printSuccess, printTable } from "../output.js"
import { newIdempotencyKey } from "../resolve.js"

const createTestAccountMutation = `
    mutation AdminCreateTestAccount($input: AdminCreateTestAccountInput!) {
        adminCreateTestAccount(input: $input) { accountId userId email apiKeyId apiKey createdAt }
    }
`

const testAccountsQuery = `
    query AdminTestAccounts {
        adminTestAccounts { accountId userId email projectCount createdAt }
    }
`

const deleteTestAccountMutation = `
    mutation AdminDeleteTestAccount($input: AdminDeleteTestAccountInput!) {
        adminDeleteTestAccount(input: $input) { accountId userId deletedProjectIds alreadyDeleted }
    }
`

interface CreatedTestAccount {
    accountId: string
    userId: string
    email: string
    apiKeyId: string
    apiKey: string
    createdAt: string
}

/**
 * Spaceboy staff only (platform admins), and only against the development
 * platform: disposable test accounts for automated agent tests. Hidden from
 * help; the server refuses everyone else and refuses on production.
 */
export function registerOperatorCommands(program: Command): void {
    const operator = program
        .command("operator", { hidden: true })
        .description("Spaceboy staff tools (platform admins, development platform only)")
    const testAccount = operator
        .command("test-account")
        .description("Disposable test users and organizations for automated agent tests")

    testAccount
        .command("create")
        .description(
            "Create a test user + free organization (empty free slot, marked internal) and print an API key for it",
        )
        .action(async () => {
            refuseProduction()
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<{ adminCreateTestAccount: CreatedTestAccount }>(
                createTestAccountMutation,
                { input: { idempotencyKey: newIdempotencyKey() } },
            )
            const created = data.adminCreateTestAccount
            const env = {
                SPACEBOY_API_URL: resolveApiUrl(),
                SPACEBOY_API_KEY: created.apiKey,
                SPACEBOY_ACCOUNT: created.accountId,
            }
            if (json) {
                printJson({ ...created, env })
                return
            }
            printSuccess(`Created test account ${created.email} (organization ${created.accountId})`)
            for (const [name, value] of Object.entries(env)) {
                printLine(`export ${name}=${value}`)
            }
            printDiagnostic(`Delete it with: spaceboy operator test-account delete ${created.accountId}`)
        })

    testAccount
        .command("list")
        .description("List live test accounts")
        .action(async () => {
            refuseProduction()
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<{
                adminTestAccounts: Array<{ accountId: string; userId: string; email: string; projectCount: number; createdAt: string }>
            }>(testAccountsQuery)
            if (json) {
                printJson(data.adminTestAccounts)
                return
            }
            printTable(
                ["ACCOUNT", "EMAIL", "PROJECTS", "CREATED"],
                data.adminTestAccounts.map((row) => [row.accountId, row.email, String(row.projectCount), row.createdAt]),
            )
        })

    testAccount
        .command("delete <accountId>")
        .description("Delete a test account: its projects (infrastructure and repositories), key, membership and user")
        .action(async (accountId: string) => {
            refuseProduction()
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<{
                adminDeleteTestAccount: { accountId: string; userId: string; deletedProjectIds: string[]; alreadyDeleted: boolean }
            }>(deleteTestAccountMutation, { input: { accountId } })
            const deleted = data.adminDeleteTestAccount
            if (json) {
                printJson(deleted)
                return
            }
            printSuccess(
                deleted.alreadyDeleted
                    ? `Test account ${deleted.accountId} was already deleted`
                    : `Deleted test account ${deleted.accountId} and ${deleted.deletedProjectIds.length} project(s); teardown of their infrastructure continues in the background`,
            )
        })
}

function refuseProduction(): void {
    if (apiEnvironment().name === "production") {
        throw new CliError(
            "Operator test accounts exist only on the development platform. Set SPACEBOY_API_URL=https://api.dev.spaceboy.ai/graphql and use a development login.",
            EXIT_USAGE,
        )
    }
}
