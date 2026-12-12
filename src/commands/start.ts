import { existsSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { dashboardUrl, environmentNotice, hasApiKey, readConfig, writeConfig } from "../config.js"
import { CliError, EXIT_AUTH, EXIT_USAGE } from "../errors.js"
import {
    CreateAccountData,
    CreateProjectData,
    CurrentUserData,
    EnsureFirstOrganizationData,
    createAccountMutation,
    createProjectMutation,
    currentUserQuery,
    ensureFirstOrganizationMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printLine, printSuccess } from "../output.js"
import { readProjectLink } from "../projectLink.js"
import { developmentDeployWarning, DevelopmentDeployWarning, printDevelopmentDeployWarning } from "../pushPreflight.js"
import { applyOrgOption, newIdempotencyKey } from "../resolve.js"
import { awaitDeviceLogin, beginDeviceLogin, DeviceLogin, printVerification } from "./auth.js"
import { initProject } from "./init.js"
import { DEFAULT_STARTER, resolveTemplateKey } from "./projects.js"

/** The guide on the site this CLI talks to (dev.spaceboy.ai for a development login). */
export function quickstartUrl(): string {
    return `${dashboardUrl()}/docs/agents/quickstart.md`
}

/**
 * `spaceboy start`: from installed to ready in one command. Logs in when
 * needed, creates an organization when there is none, creates a project
 * from the full-stack starter, downloads it into a new folder, and says
 * what to do next. It never asks a question. Re-running it in a folder it
 * already set up creates nothing.
 */
export function registerStartCommands(program: Command): void {
    program
        .command("start")
        .description(
            "Get started in one step: log in if needed, create an organization and a project, download the full-stack starter into a new folder, print what to do next",
        )
        .option("--name <name>", "Project name", "my-app")
        .option("--dir <path>", "Folder to create (default: ./<name>)")
        .option("--template <key>", "Starter: full-stack (sign-in, Postgres, functions), blank (client-only) or a template key", DEFAULT_STARTER)
        .option("--org <name|id>", "Organization to create the project in, by name or id (an alias for SPACEBOY_ACCOUNT, for this command only; default: your default organization)")
        .option("--org-name <name>", "Organization to create when you have none (default: \"<your first name>'s workspace\")")
        .option("--yes", "Accepted for scripts; start never asks questions")
        .action(
            async (options: { name: string; dir?: string; template: string; org?: string; orgName?: string; yes?: boolean }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const dir = resolve(options.dir ?? slugForFolder(options.name))
                const rerun = startCommand(options)
                const notice = environmentNotice()
                if (notice !== undefined) {
                    printDiagnostic(notice)
                }

                // Idempotent: a folder start (or init) already linked is done.
                const linkedHere = existsSync(join(dir, ".spaceboy", "project.json"))
                    ? readProjectLink(dir)
                    : undefined
                if (linkedHere !== undefined) {
                    printDiagnostic(`${dir} is already set up for ${linkedHere}; nothing new was created.`)
                    finish(json, linkedHere, dir)
                    return
                }
                if (existsSync(dir) && readdirSync(dir).filter((name) => name !== ".DS_Store").length > 0) {
                    throw new CliError(
                        `${dir} already exists and is not empty. Pass --dir with a new folder, or --name for a different one.`,
                        EXIT_USAGE,
                    )
                }

                if (!hasApiKey()) {
                    await logIn(json, rerun)
                }

                await applyOrgOption(options.org)
                const user = (await graphqlRequest<CurrentUserData>(currentUserQuery)).currentUser
                let accountName = user.currentAccount?.name
                if (!user.currentAccount && options.orgName !== undefined) {
                    printDiagnostic(`Creating organization "${options.orgName}"...`)
                    const created = await graphqlRequest<CreateAccountData>(createAccountMutation, {
                        input: { fields: { name: options.orgName, type: "PERSONAL" }, idempotencyKey: newIdempotencyKey() },
                    })
                    writeConfig({ ...readConfig(), accountId: created.createAccount.id })
                    accountName = created.createAccount.name
                } else if (!user.currentAccount) {
                    // The server names it and converges retries on one org.
                    const ensured = (await graphqlRequest<EnsureFirstOrganizationData>(ensureFirstOrganizationMutation))
                        .ensureFirstOrganization
                    printDiagnostic(
                        ensured.created
                            ? `Created organization "${ensured.account.name}".`
                            : `Using organization "${ensured.account.name}".`,
                    )
                    writeConfig({ ...readConfig(), accountId: ensured.account.id })
                    accountName = ensured.account.name
                }

                const templateKey = resolveTemplateKey(options.template)
                printDiagnostic(`Creating project "${options.name}" in ${accountName ?? "your organization"}...`)
                const project = (
                    await graphqlRequest<CreateProjectData>(createProjectMutation, {
                        input: {
                            fields: { name: options.name, ...(templateKey ? { templateKey } : {}) },
                            idempotencyKey: newIdempotencyKey(),
                        },
                    })
                ).createProject

                // Before any code is written: would the first development deploy be refused?
                const warning = await developmentDeployWarning(project.id)
                if (warning !== undefined) {
                    printDevelopmentDeployWarning(warning)
                }
                const result = await initProject({ project: project.id, dir, progress: !json })
                finish(json, project.id, result.dir, warning)
            },
        )
}

/**
 * No key yet. In a terminal: show the link and wait for approval. Without
 * one (an agent): hand out the link, remember the login, and exit 3; the
 * next `start` resumes the same login (waiting until it is approved), so
 * the link the person opened is the one that counts.
 */
async function logIn(json: boolean, rerun: string): Promise<void> {
    const pending = readConfig().pendingLogin
    const resumable = pending !== undefined && Date.parse(pending.expiresAt) > Date.now() + 15_000
    const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true && !json
    if (resumable) {
        printDiagnostic(`Waiting for the login at ${pending.verificationUrl} (code ${pending.userCode}) to be approved...`)
        await awaitDeviceLogin(pending, json, true)
        return
    }
    const login: DeviceLogin = await beginDeviceLogin()
    if (interactive) {
        printVerification(login, false)
        await awaitDeviceLogin(login, false, true)
        return
    }
    writeConfig({
        ...readConfig(),
        pendingLogin: {
            deviceCode: login.deviceCode,
            verificationUrl: login.verificationUrl,
            userCode: login.userCode,
            expiresAt: login.expiresAt,
            pollIntervalSeconds: login.pollIntervalSeconds,
        },
    })
    printDiagnostic(`Approve this login in a browser (sign-up included): ${login.verificationUrl} (code ${login.userCode})`)
    throw new CliError(
        `Log in first: a person opens ${login.verificationUrl} and approves code ${login.userCode} ` +
            `(before ${login.expiresAt}). Then run \`${rerun}\` again; it picks up this login.`,
        EXIT_AUTH,
        undefined,
        { kind: "open_url", value: login.verificationUrl },
        {
            event: "verification",
            verificationUrl: login.verificationUrl,
            userCode: login.userCode,
            expiresAt: login.expiresAt,
            next: rerun,
        },
    )
}

function finish(json: boolean, projectId: string, dir: string, warning?: DevelopmentDeployWarning): void {
    const next =
        `Read AGENTS.md in ${dir}, build your app there, commit (git add -A && git commit -m "..."), ` +
        `then run \`spaceboy push\` to check it, deploy it and get its URL. Guide: ${quickstartUrl()}`
    if (json) {
        if (warning !== undefined) {
            printJson({ projectId, dir, next, developmentDeploy: warning })
            return
        }
        printJson({ projectId, dir, next })
        return
    }
    printSuccess(`Ready: ${dir} holds project ${projectId}, linked to Spaceboy.`)
    printLine("")
    printLine("Next:")
    printLine(`  cd ${dir}`)
    printLine("  Read AGENTS.md: where the data model, migrations, services, API and pages go.")
    printLine("  Build your app there, then commit: git add -A && git commit -m \"...\"")
    printLine("  spaceboy push        # checks it, deploys it to development, prints the URL")
    printLine("")
    printLine(`Guide: ${quickstartUrl()}`)
}

/** The command to run again, repeating the flags given. */
function startCommand(options: { name: string; dir?: string; template: string; org?: string; orgName?: string }): string {
    const parts = ["spaceboy start"]
    if (options.name !== "my-app") {
        parts.push(`--name ${JSON.stringify(options.name)}`)
    }
    if (options.dir !== undefined) {
        parts.push(`--dir ${JSON.stringify(options.dir)}`)
    }
    if (options.org !== undefined) {
        parts.push(`--org ${JSON.stringify(options.org)}`)
    }
    if (options.template !== DEFAULT_STARTER) {
        parts.push(`--template ${options.template}`)
    }
    if (options.orgName !== undefined) {
        parts.push(`--org-name ${JSON.stringify(options.orgName)}`)
    }
    return parts.join(" ")
}

/** A folder name from a project name: lower case, dashes, no surprises. */
export function slugForFolder(name: string): string {
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
    return slug.length > 0 ? slug : "my-app"
}
