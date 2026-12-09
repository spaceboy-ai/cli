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
