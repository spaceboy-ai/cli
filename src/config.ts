import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { CliError, EXIT_AUTH } from "./errors.js"

export interface CliConfig {
    apiUrl?: string
    token?: string
    /** Default organization for requests (X-Repobot-Account). */
    accountId?: string
    /** Dashboard web app base URL, for deep links printed by commands. */
    dashboardUrl?: string
    /**
     * A browser-approval login `spaceboy start` handed out without waiting
     * (no terminal): the next `start` resumes it instead of minting a new
     * code, so the link the person already opened stays the one that counts.
     */
    pendingLogin?: {
        deviceCode: string
        verificationUrl: string
        userCode: string
        expiresAt: string
        pollIntervalSeconds: number
    }
}

/** Whether an API key is available (env or config file), without throwing. */
export function hasApiKey(): boolean {
    return (env("SPACEBOY_API_KEY", "REPOBOT_API_KEY") ?? readConfig().token) !== undefined
}

export const DEFAULT_API_URL = "https://api.spaceboy.ai/graphql"

export const DEFAULT_DASHBOARD_URL = "https://spaceboy.ai"

const DEVELOPMENT_DASHBOARD_URL = "https://dev.spaceboy.ai"

/** Which Spaceboy an API endpoint belongs to. */
export interface ApiEnvironment {
    name: "production" | "development" | "custom"
    /** The endpoint's host, e.g. api.dev.spaceboy.ai. */
    host: string
}

/**
 * Production is the default endpoint (and its Cloud Functions origin);
 * development is Spaceboy's own dev deployment; anything else (an emulator,
 * a proxy) is "custom".
 */
export function apiEnvironment(apiUrl: string = resolveApiUrl()): ApiEnvironment {
    let host = apiUrl
    try {
        host = new URL(apiUrl).host
    } catch {
        // Not a URL: show it as given.
    }
    if (host === "api.spaceboy.ai" || host.includes("repobot-prod-")) {
        return { name: "production", host }
    }
    if (host === "api.dev.spaceboy.ai" || host.includes("repobot-dev-")) {
        return { name: "development", host }
    }
    return { name: "custom", host }
}

/**
 * One short line naming the backend the CLI talks to, or undefined on
 * production (the default needs no remark). Shown by `whoami` and at the
 * top of `start` and `push`, so a login made against one environment is
 * never mistaken for the other.
 */
export function environmentNotice(apiUrl: string = resolveApiUrl()): string | undefined {
    const environment = apiEnvironment(apiUrl)
    if (environment.name === "production") {
        return undefined
    }
    return `Spaceboy (${environment.name === "custom" ? "custom API" : environment.name}): ${environment.host}`
}

/** Prefer SPACEBOY_* env, then the REPOBOT_* fallback. */
function env(spaceboyKey: string, repobotKey: string): string | undefined {
    return process.env[spaceboyKey] ?? process.env[repobotKey]
}

/** Base URL for dashboard deep links (Integrations, Usage, ...). */
export function dashboardUrl(): string {
    const base =
        env("SPACEBOY_DASHBOARD_URL", "REPOBOT_DASHBOARD_URL") ??
        readConfig().dashboardUrl ??
        (apiEnvironment().name === "development" ? DEVELOPMENT_DASHBOARD_URL : DEFAULT_DASHBOARD_URL)
    return base.replace(/\/$/, "")
}

function spaceboyConfigPath(): string {
    return join(homedir(), ".spaceboy", "config.json")
}

function repobotConfigPath(): string {
    return join(homedir(), ".repobot", "config.json")
}

/**
 * Config file path. Override with SPACEBOY_CONFIG_PATH (or REPOBOT_CONFIG_PATH).
 * Otherwise prefer ~/.spaceboy/config.json; fall back to ~/.repobot/config.json
 * for reads when the new file does not exist yet.
 */
export function configPath(): string {
    const override = env("SPACEBOY_CONFIG_PATH", "REPOBOT_CONFIG_PATH")
    if (override !== undefined) {
        return override
    }
    const spaceboy = spaceboyConfigPath()
    if (existsSync(spaceboy) || !existsSync(repobotConfigPath())) {
        return spaceboy
    }
    return repobotConfigPath()
}

function writeConfigPath(): string {
    return env("SPACEBOY_CONFIG_PATH", "REPOBOT_CONFIG_PATH") ?? spaceboyConfigPath()
}

/** Directory beside the CLI config (honours SPACEBOY_CONFIG_PATH and the home folder) for CLI-local state. */
export function cliStateDir(): string {
    return dirname(writeConfigPath())
}

export function readConfig(): CliConfig {
    try {
        return JSON.parse(readFileSync(configPath(), "utf8")) as CliConfig
    } catch {
        return {}
    }
}

export function writeConfig(config: CliConfig): void {
    const path = writeConfigPath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
}

export interface ResolvedConfig {
    apiUrl: string
    token: string
    accountId?: string
}

/** The endpoint alone — what unauthenticated requests (device login) need. */
export function resolveApiUrl(): string {
    return env("SPACEBOY_API_URL", "REPOBOT_API_URL") ?? readConfig().apiUrl ?? DEFAULT_API_URL
}

/** Environment variables override the config file, so CI needs no `login`. */
export function resolveConfig(): ResolvedConfig {
    const fileConfig = readConfig()
    const token = env("SPACEBOY_API_KEY", "REPOBOT_API_KEY") ?? fileConfig.token
    if (!token) {
        throw new CliError(
            "Not logged in. Run `spaceboy login` (approve in a browser) or set SPACEBOY_API_KEY.",
            EXIT_AUTH,
        )
    }
    return {
        apiUrl: resolveApiUrl(),
        token,
        accountId: env("SPACEBOY_ACCOUNT", "REPOBOT_ACCOUNT") ?? fileConfig.accountId,
    }
}
