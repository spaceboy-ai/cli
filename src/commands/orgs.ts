import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { readConfig, writeConfig } from "../config.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import {
    AccountMembersData,
    CreateAccountData,
    CreateAccountInvitesData,
    CurrentUserData,
    RemoveAccountMemberData,
    RevokeAccountInviteData,
    accountMembersQuery,
    createAccountInvitesMutation,
    createAccountMutation,
    currentUserQuery,
    removeAccountMemberMutation,
    revokeAccountInviteMutation,
} from "../operations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printSuccess, printTable } from "../output.js"
import { newIdempotencyKey } from "../resolve.js"

const accountTypes = ["PERSONAL", "EDUCATIONAL", "STARTUP", "AGENCY", "COMPANY"] as const

export function registerOrgsCommands(program: Command): void {
    const orgs = program.command("orgs").description("Organizations you belong to")

    orgs.command("create")
        .description(
            "Create an organization (free; you pay per published project, see `spaceboy billing`)",
        )
        .requiredOption("--name <name>", "organization name")
        .option(
            "--type <type>",
            `organization type: ${accountTypes.map((type) => type.toLowerCase()).join(", ")}`,
            "personal",
        )
        .option("--no-default", "Do not make the new organization your default (it is, otherwise)")
        .action(async (options: { name: string; type: string; default: boolean }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const type = options.type.toUpperCase()
            if (!(accountTypes as readonly string[]).includes(type)) {
                throw new CliError(
                    `Unknown organization type "${options.type}". Use one of: ${accountTypes
                        .map((entry) => entry.toLowerCase())
                        .join(", ")}.`,
                    EXIT_USAGE,
                )
            }
            const data = await graphqlRequest<CreateAccountData>(createAccountMutation, {
                input: {
                    fields: { name: options.name, type },
                    idempotencyKey: newIdempotencyKey(),
                },
            })
            const account = data.createAccount
            // The server switches the user's current account; pin the CLI
            // default too so env-less shells land on the new org, unless
            // --no-default keeps the default where it was.
            const previous = readConfig()
            if (options.default) {
                writeConfig({ ...previous, accountId: account.id })
            }
            if (json) {
                printJson({ ...account, default: options.default })
                return
            }
            const switchBack =
                previous.accountId !== undefined && previous.accountId !== account.id
                    ? `spaceboy orgs use ${previous.accountId}`
                    : "spaceboy orgs use <accountId> (see spaceboy orgs list)"
            printSuccess(
                options.default
                    ? `Created organization ${account.name} (${account.id}) on the ${account.planCode} plan; it is now your default. To switch back: ${switchBack}`
                    : `Created organization ${account.name} (${account.id}) on the ${account.planCode} plan; your default is unchanged. To use it: spaceboy orgs use ${account.id}`,
            )
            printDiagnostic("Next: spaceboy start (a project and its full-stack starter, in a new folder)")
        })

    orgs.command("list")
        .description("List organizations")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<CurrentUserData>(currentUserQuery)
            const activeId = data.currentUser.currentAccount?.id
            if (json) {
                printJson(
                    data.currentUser.accounts.map((account) => ({
                        ...account,
                        active: account.id === activeId,
                    })),
                )
                return
            }
            printTable(
                ["ID", "NAME", "PLAN", "PROJECTS", "ACTIVE"],
                data.currentUser.accounts.map((account) => [
                    account.id,
                    account.name,
                    account.planCode,
                    `${account.projectCount}/${account.maxProjects}`,
                    account.id === activeId ? "*" : "",
                ]),
            )
        })

    registerMembersCommands(program, orgs)

    orgs.command("use <accountId>")
        .description("Set the default organization for subsequent commands")
        .action(async (accountId: string) => {
            // Validate against the API by targeting the org explicitly.
            const data = await graphqlRequest<CurrentUserData>(currentUserQuery, undefined, {
                accountId,
            })
            const account = data.currentUser.accounts.find((entry) => entry.id === accountId)
            if (!account) {
                throw new CliError(`You are not a member of organization ${accountId}.`)
            }
            const previous = readConfig()
            writeConfig({ ...previous, accountId })
            printSuccess(`Default organization set to ${account.name} (${accountId}).`)
        })
}

/** A plausible address: one @, something on both sides, a dot in the domain, no spaces. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function normalizeEmail(raw: string): string {
    const email = raw.trim().toLowerCase()
    if (!EMAIL_SHAPE.test(email)) {
        throw new CliError(`"${raw}" is not an email address.`, EXIT_USAGE)
    }
    return email
}

/**
 * `spaceboy orgs members list|invite|remove`: the console's Team page over
 * the same API and the same server rules (owners and admins invite and
 * remove; the plan's member limit; an API key handles MEMBER-role people
 * only). Acts on the default organization (`spaceboy orgs use`), or
 * `--org <accountId>`.
 */
function registerMembersCommands(program: Command, orgs: Command): void {
    const members = orgs
        .command("members")
        .description(
            "People in an organization: list them, invite someone (free), remove someone. Members can sign in to the organization's unpublished (development) apps.",
        )
    const isJson = (): boolean => program.opts<{ json?: boolean }>().json === true

    members
        .command("list")
        .description("List the organization's members and pending invitations")
        .option("--org <accountId>", "organization (default: your default organization)")
        .action(async (options: { org?: string }) => {
            const data = await graphqlRequest<AccountMembersData>(accountMembersQuery, undefined, {
                accountId: options.org,
            })
            if (isJson()) {
                printJson({ members: data.accountTeamMembers, pendingInvites: data.accountPendingInvites })
                return
            }
            printTable(
                ["EMAIL", "ROLE", "NAME", "USER"],
                data.accountTeamMembers.map((member) => [
                    member.email,
                    member.role.toLowerCase(),
                    `${member.firstName} ${member.lastName}`.trim() || "-",
                    member.userId,
                ]),
            )
            if (data.accountPendingInvites.length > 0) {
                printLine("")
                printTable(
                    ["INVITED", "ROLE", "SENT", "EXPIRES"],
                    data.accountPendingInvites.map((invite) => [
                        invite.invitedEmail,
                        invite.invitedRole.toLowerCase(),
                        formatInstant(invite.sentAt),
                        formatInstant(invite.expiresAt),
                    ]),
                )
            }
        })

    members
        .command("invite <email>")
        .description(
            "Invite someone as a member (free; owners and admins). They get an email and join when they sign in; owners and admins are added in the console.",
        )
        .option("--org <accountId>", "organization (default: your default organization)")
        .action(async (rawEmail: string, options: { org?: string }) => {
            const email = normalizeEmail(rawEmail)
            const current = await graphqlRequest<AccountMembersData>(accountMembersQuery, undefined, {
                accountId: options.org,
            })
            const existing = current.accountTeamMembers.find((member) => member.email.toLowerCase() === email)
            if (existing) {
                if (isJson()) {
                    printJson({ status: "already_member", member: existing })
                    return
                }
                printSuccess(`${email} is already a member (${existing.role.toLowerCase()}); nothing to do.`)
                return
            }
            const data = await graphqlRequest<CreateAccountInvitesData>(
                createAccountInvitesMutation,
                {
                    input: {
                        fields: { rows: [{ email, role: "MEMBER" }] },
                        idempotencyKey: newIdempotencyKey(),
                    },
                },
                { accountId: options.org },
            )
            const invite = data.createAccountInvites.find((entry) => entry.invitedEmail.toLowerCase() === email)
            const wasPending = current.accountPendingInvites.some((entry) => entry.invitedEmail.toLowerCase() === email)
            if (isJson()) {
                printJson({ status: wasPending ? "already_invited" : "invited", invite: invite ?? null })
                return
            }
            printSuccess(
                wasPending
                    ? `${email} already has a pending invitation (expires ${formatInstant(invite?.expiresAt)}).`
                    : `Invited ${email} as a member; the invitation email is on its way (expires ${formatInstant(invite?.expiresAt)}).`,
            )
            printDiagnostic(
                "Once they accept (by signing in to Spaceboy with that address), they are a member: they see the organization's projects and can sign in to its development apps.",
            )
        })

    members
        .command("remove <email>")
        .description(
            "Remove a member, or withdraw a pending invitation (owners and admins; owners and admins themselves are removed in the console)",
        )
        .option("--org <accountId>", "organization (default: your default organization)")
        .action(async (rawEmail: string, options: { org?: string }) => {
            const email = normalizeEmail(rawEmail)
            const current = await graphqlRequest<AccountMembersData>(accountMembersQuery, undefined, {
                accountId: options.org,
            })
            const member = current.accountTeamMembers.find((entry) => entry.email.toLowerCase() === email)
            if (member) {
                const data = await graphqlRequest<RemoveAccountMemberData>(
                    removeAccountMemberMutation,
                    { input: { userId: member.userId, idempotencyKey: newIdempotencyKey() } },
                    { accountId: options.org },
                )
                if (isJson()) {
                    printJson({ status: "removed", member: data.removeAccountMember })
                    return
                }
                printSuccess(`Removed ${email} from the organization; their API keys for it are revoked.`)
                return
            }
            const invite = current.accountPendingInvites.find((entry) => entry.invitedEmail.toLowerCase() === email)
            if (invite) {
                const data = await graphqlRequest<RevokeAccountInviteData>(
                    revokeAccountInviteMutation,
                    { input: { inviteId: invite.id, idempotencyKey: newIdempotencyKey() } },
                    { accountId: options.org },
                )
                if (isJson()) {
                    printJson({ status: "invite_revoked", invite: data.revokeAccountInvite })
                    return
                }
                printSuccess(`Withdrew the pending invitation for ${email}.`)
                return
            }
            throw new CliError(
                `${email} is neither a member of this organization nor invited to it. \`spaceboy orgs members list\` shows who is.`,
            )
        })
}
