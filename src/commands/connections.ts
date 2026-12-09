import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_FORBIDDEN, EXIT_USAGE } from "../errors.js"
import { formatInstant, printJson, printLine, printSuccess, printTable } from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { resolveAccount } from "../resolve.js"

/**
 * Connections (server docs/connections.md): an outside provider's key that a
 * person pasted once in the console, kept by Spaceboy, used by your app
 * through Spaceboy so neither your app nor your agent ever holds it.
 *
 * Every command is non-interactive and takes --json. No flag, prompt or
 * stdin path accepts a key: pasting happens only in the console. An attach
 * the policy does not allow exits 4 with a stable `code`, a `url` where a
 * person can change the policy later, and the command to run again.
 */

const attachmentFields = `id name projectId projectName environmentId environmentName environmentTarget mode scopes dailyCallLimit policyVersion standing attachedVia attachedBy attachedTime lastCheckTime lastCheckResult`
const authorisationFields = `id name label providerType baseUrlTest baseUrlLive credentialPlacement credentialName state
    policy { version liveAllowed projectScope projectIds liveProjectScope liveProjectIds scopes dailyCallLimit attachers expiresAt }
    credentials { mode fingerprint writtenTime writtenBy } activeAttachmentCount createdBy createdTime revokedTime`
const refusalFields = `code message name projectId environmentId url nextCommand continue`

const connectionsQuery = `
  query CliConnections($input: ConnectionsInput!) {
    connections(input: $input) { enabled authorisations { ${authorisationFields} } attachments { ${attachmentFields} } }
  }
`
const attachMutation = `
  mutation CliAttachConnection($input: AttachConnectionInput!) {
    attachConnection(input: $input) { results { outcome environmentId environmentName mode attachment { ${attachmentFields} } refusal { ${refusalFields} } } }
  }
`
const detachMutation = `
  mutation CliDetachConnection($input: DetachConnectionInput!) {
    detachConnection(input: $input) { ${attachmentFields} }
  }
`
const checkMutation = `
  mutation CliCheckConnections($input: CheckConnectionsInput!) {
    checkConnections(input: $input) { result detail providerCall attachment { ${attachmentFields} } }
  }
`
const revokeMutation = `
  mutation CliRevokeConnection($input: RevokeConnectionAuthorisationInput!) {
    revokeConnectionAuthorisation(input: $input) { ${authorisationFields} }
  }
`
const auditQuery = `
  query CliConnectionAudit($input: ConnectionAuditInput!) {
    connectionAudit(input: $input) { id time action actorType actorUserId actorApiKeyId authorisationId name attachmentId projectId environmentId policyVersion mode credentialFingerprint detail }
  }
`

export interface ConnectionAttachmentGql {
    id: string
    name: string
    projectId: string
    projectName: string
    environmentId: string
    environmentName: string
    environmentTarget: string
    mode: "TEST" | "LIVE"
    scopes: string[]
    dailyCallLimit: number
    policyVersion: number
    standing: string
    attachedVia: string
    attachedBy: string
    attachedTime: string
    lastCheckTime: string | null
    lastCheckResult: string | null
}

export interface ConnectionAuthorisationGql {
    id: string
    name: string
    label: string
    providerType: string
    state: string
    policy: {
        version: number
        liveAllowed: boolean
        projectScope: string
        projectIds: string[]
        liveProjectScope: string
        liveProjectIds: string[]
        scopes: string[]
        dailyCallLimit: number
        attachers: string
        expiresAt: string | null
    }
    credentials: { mode: string; fingerprint: string; writtenTime: string; writtenBy: string }[]
    activeAttachmentCount: number
    createdBy: string
    createdTime: string
}

interface ConnectionRefusalGql {
    code: string
    message: string
    name: string
    projectId: string | null
    environmentId: string | null
    url: string
    nextCommand: string
    continue: string
}

interface AttachResultGql {
    outcome: "ATTACHED" | "ALREADY_ATTACHED" | "REFUSED"
    environmentId: string | null
    environmentName: string | null
    mode: "TEST" | "LIVE" | null
    attachment: ConnectionAttachmentGql | null
    refusal: ConnectionRefusalGql | null
}

const TARGETS = ["development", "production", "all"] as const

function targetOf(value: string | undefined, fallback: (typeof TARGETS)[number]): string {
    const target = (value ?? fallback).toLowerCase()
    if (!(TARGETS as readonly string[]).includes(target)) {
        throw new CliError(`--env takes development, production or all (got "${value}").`, EXIT_USAGE)
    }
    return target.toUpperCase()
}

const lower = (mode: string | null | undefined): string => (mode ?? "").toLowerCase()

export function registerConnectionsCommands(program: Command): void {
    const connections = program
        .command("connections")
        .description(
            "Outside services your app uses without holding their keys: a person pastes a key once in the console, " +
                "agents attach it to projects within the policy they chose. Never accepts or prints a key",
        )
    const isJson = (): boolean => program.opts<{ json?: boolean }>().json === true

    connections
        .command("list", { isDefault: true })
        .description("Connections in this organisation, what agents may do with each (the policy), and where they are attached")
        .option("--project <projectId>", "Only attachments of this project")
        .action(async (options: { project?: string }) => {
            const account = await resolveAccount()
            const data = await graphqlRequest<{
                connections: { enabled: boolean; authorisations: ConnectionAuthorisationGql[]; attachments: ConnectionAttachmentGql[] }
            }>(connectionsQuery, { input: { accountId: account.id, projectId: options.project ?? null } })
            const overview = data.connections
            if (isJson()) {
                printJson({
                    enabled: overview.enabled,
                    connections: overview.authorisations.map(jsonAuthorisation),
                    attachments: overview.attachments.map(jsonAttachment),
                })
                return
            }
            if (!overview.enabled) {
                printLine("Connections are not available on this platform yet.")
                return
            }
            if (overview.authorisations.length === 0) {
                printLine("No connections yet. A person adds one once in the console (Connections); then `spaceboy connections attach <name>`.")
                return
            }
            printTable(
                ["NAME", "MODES", "AGENTS MAY", "PROJECTS", "LIMIT/DAY", "ATTACHED", "STATE"],
                overview.authorisations.map((row) => [
                    row.name,
                    row.credentials.map((credential) => `${lower(credential.mode)} (${credential.fingerprint})`).join(", ") || "-",
                    row.policy.liveAllowed ? "test and live" : "test only",
                    row.policy.projectScope === "ANY" ? "any" : `${row.policy.projectIds.length} named`,
                    String(row.policy.dailyCallLimit),
                    String(row.activeAttachmentCount),
                    lower(row.state),
                ]),
            )
            if (overview.attachments.length > 0) {
                printLine("")
                printTable(
                    ["NAME", "PROJECT", "ENVIRONMENT", "MODE", "BY", "STANDING"],
                    overview.attachments.map((row) => [row.name, row.projectName, row.environmentName, lower(row.mode), row.attachedBy, lower(row.standing)]),
                )
            }
        })

    connections
        .command("attach <name>")
        .description(
            "Attach a connection to a project's environments. Production takes the live key and needs live allowed for the project. " +
                "No person is involved when the policy allows it; otherwise exits 4 with a code and the one thing a person can change",
        )
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--env <target>", "development, production or all (default development)")
        .option("--environment <environmentId>", "One environment by id (overrides --env)")
        .action(async (name: string, options: { project?: string; env?: string; environment?: string }) => {
            const projectId = requireProjectId(options.project)
            const target = targetOf(options.env, "development")
            const account = await resolveAccount()
            const data = await graphqlRequest<{ attachConnection: { results: AttachResultGql[] } }>(attachMutation, {
                input: { accountId: account.id, name, projectId, target, environmentId: options.environment ?? null },
            })
            const results = data.attachConnection.results
            const events = results.map(attachEvent)
            const refused = results.filter((result) => result.outcome === "REFUSED")
            if (refused.length > 0) {
                const first = refused[0]!.refusal!
                throw new CliError(
                    `${first.message}\n\n  ${first.url}\n\nThen: ${first.nextCommand}\n${first.continue}`,
                    EXIT_FORBIDDEN,
                    first.code,
                    { kind: "open_url", value: first.url },
                    { results: events, refusal: jsonRefusal(first) },
                )
            }
            if (isJson()) {
                printJson({ results: events })
                return
            }
            for (const result of results) {
                printSuccess(
                    `${result.outcome === "ATTACHED" ? "Attached" : "Already attached:"} ${name} to ${result.environmentName} in ${lower(result.mode)} mode` +
                        ` (${result.attachment!.dailyCallLimit} calls/day, policy version ${result.attachment!.policyVersion})`,
                )
            }
        })

    connections
        .command("detach <name>")
        .description("Detach a connection from a project's environments; the relay refuses it at once")
        .option("--project <projectId>", "Project id (default: the folder's `spaceboy init` link)")
        .option("--env <target>", "development, production or all (default all)")
        .option("--environment <environmentId>", "One environment by id (overrides --env)")
        .action(async (name: string, options: { project?: string; env?: string; environment?: string }) => {
            const projectId = requireProjectId(options.project)
            const account = await resolveAccount()
            const data = await graphqlRequest<{ detachConnection: ConnectionAttachmentGql[] }>(detachMutation, {
                input: { accountId: account.id, name, projectId, target: targetOf(options.env, "all"), environmentId: options.environment ?? null },
            })
            if (isJson()) {
                printJson({ detached: data.detachConnection.map(jsonAttachment) })
                return
            }
            if (data.detachConnection.length === 0) {
                printLine(`${name} was not attached there.`)
                return
            }
            for (const row of data.detachConnection) {
                printSuccess(`Detached ${name} from ${row.environmentName}.`)
            }
        })

    connections
        .command("check [name]")
        .description(
            "Check attachments: still inside the policy, connection not revoked or expired, key stored for the mode. " +
                "Exits 1 when any is not ok. (The provider call check arrives with the relay.)",
        )
        .option("--project <projectId>", "Only this project")
        .action(async (name: string | undefined, options: { project?: string }) => {
            const account = await resolveAccount()
            const data = await graphqlRequest<{
                checkConnections: { result: string; detail: string; providerCall: string; attachment: ConnectionAttachmentGql }[]
            }>(checkMutation, { input: { accountId: account.id, name: name ?? null, projectId: options.project ?? null } })
            const results = data.checkConnections.map((check) => ({
                event: "checked",
                name: check.attachment.name,
                project: check.attachment.projectId,
                environment: check.attachment.environmentId,
                environmentName: check.attachment.environmentName,
                mode: lower(check.attachment.mode),
                key: check.result,
                detail: check.detail,
                providerCall: check.providerCall,
            }))
            const failing = results.filter((result) => result.key !== "ok")
            if (failing.length > 0) {
                throw new CliError(
                    failing.map((result) => `${result.name} on ${result.environmentName}: ${result.key}. ${result.detail}`).join("\n"),
                    EXIT_FAILURE,
                    "CONNECTION_CHECK_FAILED",
                    { kind: "run_command", value: "spaceboy connections list" },
                    { results },
                )
            }
            if (isJson()) {
                printJson({ results })
                return
            }
            if (results.length === 0) {
                printLine("Nothing attached to check.")
                return
            }
            for (const result of results) {
                printSuccess(`${result.name} on ${result.environmentName} (${result.mode}): ok`)
            }
        })

    connections
        .command("revoke <name>")
        .description(
            "Revoke a connection everywhere: every attachment stops and Spaceboy deletes its copy of the key. " +
                "The key still exists at the provider until you delete it there. Needs --yes",
        )
        .option("--yes", "Confirm")
        .action(async (name: string, options: { yes?: boolean }) => {
            if (options.yes !== true) {
                throw new CliError(
                    `Revoking ${name} stops it in every project. Run again with --yes: spaceboy connections revoke ${name} --yes`,
                    EXIT_USAGE,
                )
            }
            const account = await resolveAccount()
            const data = await graphqlRequest<{ revokeConnectionAuthorisation: ConnectionAuthorisationGql }>(revokeMutation, {
                input: { accountId: account.id, name },
            })
            const revoked = data.revokeConnectionAuthorisation
            const notice = "Spaceboy deleted its copy of the key. The key still exists at the provider until you delete it there."
            if (isJson()) {
                printJson({ event: "revoked", connection: jsonAuthorisation(revoked), notice })
                return
            }
            printSuccess(`Revoked ${name} everywhere. ${notice}`)
        })

    connections
        .command("audit")
        .description("The record: who connected what with which policy, every attachment and the policy version that allowed it, refusals, keys written and deleted, revocations")
        .option("--name <name>", "One connection")
        .option("--project <projectId>", "One project")
        .option("--limit <n>", "How many records, newest first (default 100, at most 500)")
        .action(async (options: { name?: string; project?: string; limit?: string }) => {
            const limit = options.limit === undefined ? null : Number(options.limit)
            if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
                throw new CliError("--limit takes a whole number.", EXIT_USAGE)
            }
            const account = await resolveAccount()
            const data = await graphqlRequest<{
                connectionAudit: {
                    id: string
                    time: string
                    action: string
                    actorType: string
                    actorApiKeyId: string | null
                    name: string | null
                    projectId: string | null
                    environmentId: string | null
                    policyVersion: number | null
                    mode: string | null
                    credentialFingerprint: string | null
                    detail: string | null
                }[]
            }>(auditQuery, { input: { accountId: account.id, name: options.name ?? null, projectId: options.project ?? null, limit } })
            const events = data.connectionAudit.map((event) => ({
                ...event,
                detail: event.detail === null ? null : (JSON.parse(event.detail) as unknown),
            }))
            if (isJson()) {
                printJson({ events })
                return
            }
            if (events.length === 0) {
                printLine("No records yet.")
                return
            }
            printTable(
                ["TIME", "ACTION", "BY", "NAME", "PROJECT", "MODE", "POLICY", "FINGERPRINT"],
                data.connectionAudit.map((event) => [
                    formatInstant(event.time),
                    event.action,
                    event.actorType === "AGENT" ? `agent (${event.actorApiKeyId ?? "?"})` : lower(event.actorType),
                    event.name ?? "-",
                    event.projectId ?? "-",
                    lower(event.mode) || "-",
                    event.policyVersion === null ? "-" : `v${event.policyVersion}`,
                    event.credentialFingerprint ?? "-",
                ]),
            )
        })
}

function attachEvent(result: AttachResultGql): Record<string, unknown> {
    if (result.outcome === "REFUSED") {
        return { event: "refused", environment: result.environmentId, environmentName: result.environmentName, mode: lower(result.mode), ...jsonRefusal(result.refusal!) }
    }
    const attachment = result.attachment!
    return {
        event: result.outcome === "ATTACHED" ? "attached" : "already_attached",
        name: attachment.name,
        project: attachment.projectId,
        environment: attachment.environmentId,
        environmentName: attachment.environmentName,
        mode: lower(attachment.mode),
        limit: `${attachment.dailyCallLimit} calls/day`,
        policyVersion: attachment.policyVersion,
        attachment: attachment.id,
    }
}

function jsonRefusal(refusal: ConnectionRefusalGql): Record<string, unknown> {
    return {
        code: refusal.code,
        name: refusal.name,
        for: refusal.projectId,
        message: refusal.message,
        url: refusal.url,
        next_command: refusal.nextCommand,
        continue: refusal.continue,
    }
}

function jsonAuthorisation(row: ConnectionAuthorisationGql): Record<string, unknown> {
    return {
        name: row.name,
        id: row.id,
        label: row.label,
        provider: row.providerType,
        state: lower(row.state),
        keys: row.credentials.map((credential) => ({ mode: lower(credential.mode), fingerprint: credential.fingerprint, written: credential.writtenTime, by: credential.writtenBy })),
        policy: {
            version: row.policy.version,
            modes: row.policy.liveAllowed ? ["test", "live"] : ["test"],
            projects: row.policy.projectScope === "ANY" ? "any" : row.policy.projectIds,
            liveProjects: !row.policy.liveAllowed ? [] : row.policy.liveProjectScope === "ANY" ? "any" : row.policy.liveProjectIds,
            scopes: row.policy.scopes,
            dailyCallLimit: row.policy.dailyCallLimit,
            attachers: row.policy.attachers === "PEOPLE_ONLY" ? "people" : "agents and people",
            expiresAt: row.policy.expiresAt,
        },
        attachments: row.activeAttachmentCount,
        by: `${row.createdBy}, ${row.createdTime.slice(0, 10)}`,
    }
}

function jsonAttachment(row: ConnectionAttachmentGql): Record<string, unknown> {
    return {
        id: row.id,
        name: row.name,
        project: row.projectId,
        projectName: row.projectName,
        environment: row.environmentId,
        environmentName: row.environmentName,
        mode: lower(row.mode),
        standing: lower(row.standing),
        limit: `${row.dailyCallLimit} calls/day`,
        policyVersion: row.policyVersion,
        attachedBy: row.attachedBy,
        attachedVia: lower(row.attachedVia),
        attachedTime: row.attachedTime,
        lastCheck: row.lastCheckTime === null ? null : { time: row.lastCheckTime, result: row.lastCheckResult },
    }
}
