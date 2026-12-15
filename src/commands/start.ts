import { existsSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { recordCliStart } from "../telemetry.js"
import { dashboardUrl, environmentNotice, hasApiKey, readConfig, writeConfig } from "../config.js"
import { CliError, EXIT_AUTH, EXIT_USAGE } from "../errors.js"
import {
    CreateAccountData,
    CreateProjectData,
    CurrentUserData,
    EnsureFirstOrganizationData,
    RequestStarterPredeployData,
    createAccountMutation,
    createProjectMutation,
    currentUserQuery,
    ensureFirstOrganizationMutation,
    requestStarterPredeployMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printLine, printSuccess } from "../output.js"
import { readProjectLink } from "../projectLink.js"
import {
    enableManifestPlatforms,
    MANIFEST_FILE,
    ManifestPlatform,
    MobilePlatform,
    parsePlatformList,
} from "../manifestPlatforms.js"
import { deployBlockedFrom, developmentDeployWarning, DevelopmentDeployWarning, printDevelopmentDeployWarning } from "../pushPreflight.js"
import { applyOrgOption, newIdempotencyKey } from "../resolve.js"
import { awaitDeviceLogin, beginDeviceLogin, DeviceLogin, printVerification } from "./auth.js"
import { checkoutNextSteps, commit, initProject } from "./init.js"
import { DEFAULT_STARTER, resolveTemplateKey } from "./projects.js"

/** The guide on the site this CLI talks to (dev.spaceboy.ai for a development login). */
export function quickstartUrl(): string {
    return `${dashboardUrl()}/docs/agents/quickstart.md`
}

/** The one-page build guide (table, job, endpoint, page, sign-in), linked first from llms.txt. */
export function buildGuideUrl(): string {
    return `${dashboardUrl()}/docs/agents/build-a-full-stack-app.md`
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
        .option(
            "--platforms <list>",
            "Phone apps to turn on besides the web app: ios, android or ios,android (sets `platforms` in repobot.deploy.json and commits it; nothing is built or charged)",
        )
        .option("--yes", "Accepted for scripts; start never asks questions")
        .action(
            async (options: StartOptions & { yes?: boolean }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const dir = resolve(options.dir ?? slugForFolder(options.name))
                const mobile = options.platforms !== undefined ? parsePlatformList(options.platforms) : []
                if (mobile.length > 0 && resolveTemplateKey(options.template) === resolveTemplateKey("blank")) {
                    throw new CliError(
                        "--platforms needs the full-stack starter: the blank starter is a client-only site with no phone apps. Drop --template blank.",
                        EXIT_USAGE,
                    )
                }
                // A wrapper (create-spaceboy-app) names its own command to run again.
                const rerun = process.env["SPACEBOY_START_RERUN"]?.trim() || startCommand(options)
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
                    finish(json, linkedHere, dir, undefined, turnOnPlatforms(dir, mobile))
                    return
                }
                if (existsSync(dir) && readdirSync(dir).filter((name) => name !== ".DS_Store").length > 0) {
                    throw new CliError(
                        `${dir} already exists and is not empty. Pass --dir with a new folder, or --name for a different one.`,
                        EXIT_USAGE,
                    )
                }

                // Anonymous count (SPACEBOY_TELEMETRY=0 turns it off), alongside the
                // command. The rerun that resumes a pending login is the same try.
                if (hasApiKey() || readConfig().pendingLogin === undefined) {
                    void recordCliStart(hasApiKey())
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
                // Never when the first deploy would be refused: it would only be refused too.
                const starterDeploy = deployBlockedFrom(warning) === undefined ? await requestStarterPredeploy(project.id) : undefined
                if (starterDeploy !== undefined && !json) {
                    printDiagnostic(
                        `Deploying the untouched starter to development in the background (deploy ${starterDeploy.id}) so it is warm for your first push. ` +
                            "Nothing to wait for: `spaceboy push` takes over from it.",
                    )
                }
                finish(json, project.id, result.dir, warning, turnOnPlatforms(result.dir, mobile), starterDeploy)
            },
        )
}

/** How long start gives the starter predeploy request before going on without it. */
export const starterPredeployTimeouts = { requestMs: 15_000 }

/**
 * Asks the platform to deploy the untouched starter now (in the background,
 * server side), so the development environment is warm by the first push.
 * Best effort: any refusal, an older server without the mutation, or a slow
 * answer leaves start exactly as it was. Never waits for the deploy itself.
 */
async function requestStarterPredeploy(projectId: string): Promise<{ id: string; status: string } | undefined> {
    try {
        const data = await graphqlRequest<RequestStarterPredeployData>(
            requestStarterPredeployMutation,
            { input: { projectId } },
            { timeoutMs: starterPredeployTimeouts.requestMs },
        )
        const deploy = data.userDidRequestStarterPredeploy
        return deploy ? { id: deploy.id, status: deploy.status } : undefined
    } catch {
        return undefined
    }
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

interface StartOptions {
    name: string
    dir?: string
    template: string
    org?: string
    orgName?: string
    platforms?: string
}

/** What --platforms did to the checkout; undefined when none were asked for. */
interface PlatformsOutcome {
    /** `platforms` in repobot.deploy.json now; null when the checkout has none. */
    platforms: ManifestPlatform[] | null
    /** Asked for but not written (no manifest): turn them on through the API instead. */
    fallback: string[]
}

/**
 * Writes the asked-for phone platforms into the checkout's manifest and
 * commits them, so the first `push` carries the choice. Running it again
 * changes nothing.
 */
function turnOnPlatforms(dir: string, mobile: readonly MobilePlatform[]): PlatformsOutcome | undefined {
    if (mobile.length === 0) {
        return undefined
    }
    const result = enableManifestPlatforms(dir, mobile)
    if (result === undefined) {
        const fallback = mobile.map((platform) => `spaceboy platforms enable ${platform.toLowerCase()}`)
        printDiagnostic(`${MANIFEST_FILE} is missing in ${dir}; turn the apps on with: ${fallback.join(" && ")}`)
        return { platforms: null, fallback }
    }
    if (result.changed) {
        commit(dir, `Turn on the ${mobile.map(platformLabel).join(" and ")} app${mobile.length > 1 ? "s" : ""}`, [MANIFEST_FILE])
    }
    return { platforms: result.platforms, fallback: [] }
}

function platformLabel(platform: ManifestPlatform): string {
    return platform === "IOS" ? "iOS" : platform === "ANDROID" ? "Android" : "web"
}

function finish(
    json: boolean,
    projectId: string,
    dir: string,
    warning?: DevelopmentDeployWarning,
    platformsOutcome?: PlatformsOutcome,
    starterDeploy?: { id: string; status: string },
): void {
    const platforms = platformsOutcome !== undefined ? { platforms: platformsOutcome.platforms } : {}
    const blocked = deployBlockedFrom(warning)
    if (blocked !== undefined) {
        // Blocked first, and no "build, commit, push": building now would be
        // wasted until the person chooses (never a paid command as the default).
        const next = `${blocked.ask} Once they have chosen and it is done, read AGENTS.md in ${dir}, build, commit and run \`spaceboy push\`. Guide: ${quickstartUrl()}`
        if (json) {
            printJson({ blocked, projectId, dir, ...platforms, next, developmentDeploy: warning })
            return
        }
        printLine(`Blocked: project ${projectId} is set up in ${dir}, but its first deploy would be refused (${blocked.reason}).`)
        printLine(blocked.ask)
        printLine("")
        blocked.options.forEach((option, index) => {
            printLine(`  ${index + 1}. ${option.summary}`)
            printLine(`     ${option.command}`)
        })
        if (blocked.options.length > 0) {
            printLine("")
        }
        printLine(`Guide: ${quickstartUrl()}`)
        return
    }
    const fallback = platformsOutcome?.fallback ?? []
    const next =
        (fallback.length > 0 ? `First turn the phone apps on: ${fallback.join(" && ")}. ` : "") +
        `Read the build guide ${buildGuideUrl()} (one page), build your app in ${dir}, commit (git add -A && git commit -m "..."), ` +
        `then run \`spaceboy push\` to check it, deploy it and get its URL. A deployed endpoint's exact URL: \`spaceboy url <function>\`. Reference: ${quickstartUrl()}`
    if (json) {
        const phoneApps = (platformsOutcome?.platforms ?? []).some((platform) => platform !== "WEB")
            ? ["Phone apps: build ios/ in Xcode and android/ in Android Studio on this machine (docs/ios-app.md, docs/android-app.md)."]
            : []
        const nextSteps = [...fallback, ...checkoutNextSteps(dir, projectId), ...phoneApps]
        printJson({ projectId, dir, ...platforms, ...(starterDeploy !== undefined ? { starterDeploy } : {}), next, nextSteps })
        return
    }
    printSuccess(`Ready: ${dir} holds project ${projectId}, linked to Spaceboy.`)
    if (platformsOutcome?.platforms) {
        printLine(`Apps: ${platformsOutcome.platforms.map(platformLabel).join(", ")} (platforms in ${MANIFEST_FILE})`)
    }
    printLine("")
    printLine("Next:")
    printLine(`  cd ${dir}`)
    for (const command of fallback) {
        printLine(`  ${command}`)
    }
    printLine("  git add -A && git commit -m \"...\"   # after you build the app")
    printLine("  spaceboy push        # checks it, deploys it to development, prints the URL")
    printLine("  spaceboy url <function>   # the exact public URL of a deployed endpoint")
    printLine("")
    printLine(`Build guide (read this first, one page): ${buildGuideUrl()}`)
    printLine(`Reference: ${quickstartUrl()}`)
}

/** The command to run again, repeating the flags given. */
function startCommand(options: StartOptions): string {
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
    if (options.platforms !== undefined) {
        parts.push(`--platforms ${options.platforms}`)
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
