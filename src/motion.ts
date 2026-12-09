import { AGENT_ENV, decideArt, type ArtGate } from "./style.js"
import { PALETTE, compose, resolve, size, still, type Grid, type Mode, type Variant } from "./art.js"

export { AGENT_ENV, decideArt }

// ------------------------------------------------------------------ paint
function sgr(key: string, depth: Mode["color"], background: boolean): string {
    const entry = PALETTE[key]!
    if (depth === "true") {
        const n = parseInt(entry.hex.slice(1), 16)
        return `${background ? 48 : 38};2;${n >> 16};${(n >> 8) & 255};${n & 255}`
    }
    if (depth === "256") return `${background ? 48 : 38};5;${entry.x256}`
    return String(entry.x16 + (background ? 10 : 0))
}

/** Rows of cells to lines of text with ANSI colour (none at all when colour is "none"). */
export function paint(grid: Grid, mode: Mode): string[] {
    return grid.map((row) => {
        let line = ""
        let open = ""
        for (const cell of row) {
            const glyph = resolve(cell, mode)
            const codes: string[] = []
            if (mode.color !== "none") {
                if (glyph.st === "b") codes.push("1")
                if (glyph.st === "d") codes.push("2")
                if (glyph.fg) codes.push(sgr(glyph.fg, mode.color, false))
                if (glyph.bg) codes.push(sgr(glyph.bg, mode.color, true))
            }
            const want = codes.join(";")
            if (want !== open) {
                line += open === "" ? `\u001b[${want}m` : want === "" ? "\u001b[0m" : `\u001b[0;${want}m`
                open = want
            }
            line += glyph.ch
        }
        return open === "" ? line.trimEnd() : `${line}\u001b[0m`
    })
}

// ------------------------------------------------------------------- play
const HIDE = "\u001b[?25l"
const SHOW = "\u001b[?25h"

export interface PlayResult extends ArtGate {
    skipped: boolean
    interrupted: boolean
}

export interface PlayOptions {
    out?: NodeJS.WriteStream
    input?: NodeJS.ReadStream
    env?: NodeJS.ProcessEnv
    json?: boolean
    platform?: string
    /** Override parts of the gate (used by the demo switch). */
    force?: Partial<ArtGate>
    signals?: NodeJS.Process
}

/**
 * Print a variant. A "plain" gate prints nothing and returns (the caller
 * keeps today's output). Whatever happens (a key, Ctrl-C, a signal, a
 * resize) the last thing on screen is the still, the cursor is visible, and
 * stdin is as it was found. A Ctrl-C ends the motion early with the still
 * and resolves with interrupted: true; the caller keeps its own exit code.
 */
export async function play(variant: Variant, options: PlayOptions = {}): Promise<PlayResult> {
    const out = options.out ?? process.stdout
    const input = options.input ?? process.stdin
    const signals = options.signals ?? process
    const need = size(variant)
    const gate: ArtGate = {
        ...decideArt({
            env: options.env ?? process.env,
            isTTY: out.isTTY === true,
            json: options.json ?? false,
            platform: options.platform ?? process.platform,
            columns: out.columns ?? 80,
            needColumns: need.cols,
        }),
        ...(options.force ?? {}),
    }
    if (gate.mode === "plain") return { ...gate, skipped: false, interrupted: false }
    const write = (lines: string[]) => out.write(lines.map((line) => `${line}\n`).join(""))
    const final = paint(still(variant), gate)
    const moving = variant.frames.length > 1
    if (gate.mode === "animate" && need.rows >= (out.rows ?? 24)) {
        gate.mode = "static"
        gate.reason = "terminal too short"
    }
    if (gate.mode === "static" || !moving) {
        write(final)
        return { ...gate, skipped: false, interrupted: false }
    }

    let stop: "key" | "interrupt" | "resize" | null = null
    let wake = () => {}
    const halt = (why: "key" | "interrupt" | "resize") => {
        stop = stop ?? why
        wake()
    }
    const onKey = (chunk: Buffer) => halt(chunk.includes(3) ? "interrupt" : "key")
    const onSignal = () => halt("interrupt")
    const onResize = () => halt("resize")
    const onExit = () => {
        out.write(SHOW)
    }
    const raw = input.isTTY === true && typeof input.setRawMode === "function"
    if (raw) {
        input.setRawMode(true)
        input.resume()
        input.on("data", onKey)
    }
    signals.on("SIGINT", onSignal)
    signals.on("SIGTERM", onSignal)
    signals.on("exit", onExit)
    out.on("resize", onResize)

    const height = need.rows
    const frameText = (lines: string[]) => {
        const padded = [...lines, ...new Array<string>(height - lines.length).fill("")]
        return padded.map((line) => `\r${line}\u001b[K\n`).join("")
    }
    try {
        out.write(HIDE + "\n".repeat(height))
        for (const frame of variant.frames.slice(0, -1)) {
            out.write(`\u001b[${height}A` + frameText(paint(compose(variant, frame), gate)))
            await new Promise<void>((resolveSleep) => {
                const timer = setTimeout(resolveSleep, frame.ms)
                wake = () => {
                    clearTimeout(timer)
                    resolveSleep()
                }
                if (stop) wake()
            })
            if (stop) break
        }
    } finally {
        // The still replaces the last frame; the block shrinks to its height.
        out.write(`\u001b[${height}A\u001b[J` + final.map((line) => `${line}\n`).join("") + SHOW)
        if (raw) {
            input.off("data", onKey)
            input.setRawMode(false)
            input.pause()
        }
        signals.off("SIGINT", onSignal)
        signals.off("SIGTERM", onSignal)
        signals.off("exit", onExit)
        out.off("resize", onResize)
    }
    const why = stop as "key" | "interrupt" | "resize" | null
    return { ...gate, skipped: why === "key" || why === "resize", interrupted: why === "interrupt" }
}
