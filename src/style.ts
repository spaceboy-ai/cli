/**
 * Zero-dependency ANSI styling. Colors are enabled only for interactive
 * humans: stdout must be a TTY, NO_COLOR must be unset, and TERM not "dumb".
 * Piped output, --json runs, CI, and coding agents all get plain bytes, so
 * the machine-output contract is untouched.
 */

export function colorEnabled(): boolean {
    if (process.env["NO_COLOR"] !== undefined) {
        return false
    }
    if (process.env["TERM"] === "dumb") {
        return false
    }
    return process.stdout.isTTY === true
}

function wrap(open: string, close: string): (text: string) => string {
    return (text) => (colorEnabled() ? `\u001b[${open}m${text}\u001b[${close}m` : text)
}

/** Environment variables coding agents set in the shells they run. */
export const AGENT_ENV = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CURSOR_AGENT", "CODEX_SANDBOX", "CODEX_CI", "GEMINI_CLI", "AI_AGENT", "AGENT", "AIDER_MODEL", "OPENCODE"]

const isSet = (value: string | undefined): boolean => value !== undefined && value !== "" && value !== "0" && value !== "false"

function unicodeOk(env: NodeJS.ProcessEnv, platform: string): boolean {
    if (platform === "win32") return Boolean(env["WT_SESSION"]) || env["TERM_PROGRAM"] === "vscode" || Boolean(env["TERM"])
    if (env["TERM"] === "linux") return false
    const locale = env["LC_ALL"] || env["LC_CTYPE"] || env["LANG"]
    if (!locale) return platform === "darwin"
    return /utf-?8/i.test(locale)
}

function colourDepth(env: NodeJS.ProcessEnv): "true" | "256" | "16" {
    if (/^(truecolor|24bit)$/i.test(env["COLORTERM"] ?? "") || env["WT_SESSION"]) return "true"
    if (/256/.test(env["TERM"] ?? "") || ["iTerm.app", "vscode", "Apple_Terminal"].includes(env["TERM_PROGRAM"] ?? "")) return "256"
    return "16"
}

export interface ArtGate {
    /** plain: no art, today's bytes. static: the final frame only. animate: the motion, then the final frame. */
    mode: "plain" | "static" | "animate"
    color: "none" | "true" | "256" | "16"
    unicode: boolean
    reason: string
}

/**
 * The one gate every decorative path asks: is a person watching an
 * interactive terminal wide enough for the art? Anything else gets today's
 * bytes. NO_COLOR or SPACEBOY_NO_MOTION (or a 16-colour or non-Unicode
 * terminal) gets the final frame only. colorEnabled() is unchanged.
 */
export function decideArt(
    options: { env?: NodeJS.ProcessEnv; isTTY?: boolean; json?: boolean; platform?: string; columns?: number; needColumns?: number } = {},
): ArtGate {
    const env = options.env ?? process.env
    const platform = options.platform ?? process.platform
    const plainly = (reason: string): ArtGate => ({ mode: "plain", color: "none", unicode: true, reason })
    if (options.json) return plainly("--json")
    if (!(options.isTTY ?? process.stdout.isTTY === true)) return plainly("stdout is not a terminal")
    if (isSet(env["CI"])) return plainly("CI is set")
    if (env["TERM"] === "dumb") return plainly("TERM=dumb")
    const agent = AGENT_ENV.find((name) => isSet(env[name]))
    if (agent) return plainly(`run by an agent (${agent})`)
    const columns = options.columns ?? process.stdout.columns ?? 80
    if (options.needColumns !== undefined && columns <= options.needColumns) return plainly("terminal too narrow")
    const unicode = unicodeOk(env, platform)
    // NO_COLOR as colorEnabled() reads it: set at all, even empty.
    if (env["NO_COLOR"] !== undefined) return { mode: "static", color: "none", unicode, reason: "NO_COLOR" }
    const color = colourDepth(env)
    if (!unicode) return { mode: "static", color, unicode, reason: "no Unicode locale" }
    if (isSet(env["SPACEBOY_NO_MOTION"])) return { mode: "static", color, unicode, reason: "SPACEBOY_NO_MOTION" }
    if (color === "16") return { mode: "static", color, unicode, reason: "16-colour terminal" }
    return { mode: "animate", color, unicode, reason: "interactive terminal" }
}

export const bold = wrap("1", "22")
export const dim = wrap("2", "22")
export const red = wrap("31", "39")
export const green = wrap("32", "39")
export const yellow = wrap("33", "39")
export const blue = wrap("34", "39")
export const magenta = wrap("35", "39")
export const cyan = wrap("36", "39")
/**
 * Spaceboy's lime (#c8f53c) and the rocket's orange, as the nearest
 * 256-colour entries, which every modern terminal renders. Lime is the one
 * accent, as on the site: the `$` glyphs, the mark, and the success tick.
 */
export const lime = wrap("38;5;191", "39")
/** Lime upper half over an orange lower half (for "▀"): the rocket's porthole and flame. */
export const limeOverOrange = wrap("38;5;191;48;5;202", "39;49")

/**
 * Status glyphs. One accent, as on the site: success is the lime tick;
 * failure is a bold cross in the terminal's own text colour (the word
 * "Error"/the message carries the meaning, not a second colour).
 */
export const glyphs = {
    ok: () => lime("✔"),
    fail: () => bold("✖"),
    arrow: () => dim("▸"),
}
