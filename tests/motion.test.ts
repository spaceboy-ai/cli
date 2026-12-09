import { execFileSync, spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { renderBanner } from "../src/banner.js"
import { buildBanner, buildLaunch, duration, renderText, size, still, words, type Variant } from "../src/art.js"
import { AGENT_ENV, decideArt, paint, play, type PlayOptions } from "../src/motion.js"

// The art's hard rules, one test each (ported from the prototype's rule tests).
const FACTS = { commit: "4f9c2e1", took: "1m 48s", url: "https://bookings.tidepool.example" }
const launch = () => buildLaunch(FACTS)
const banner = () => buildBanner("9.9.9")
const ALL: Array<[string, () => Variant]> = [["launch-b", launch], ["banner-a", banner]]
const HUMAN = { TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8" }
const BLOCKS = /[█▀▄░]/
const ESC = "\u001b"
const SGR = /\u001b\[[0-9;]*m/g

/** A terminal small enough to reason about: text, cursor moves, erases. */
function screenOf(bytes: string): { text: string[]; cursor: boolean } {
    const lines = [""]
    let row = 0
    let col = 0
    let cursor = true
    for (let i = 0; i < bytes.length; i++) {
        const ch = bytes[i]!
        if (ch === "\n") {
            row++
            col = 0
            lines[row] ??= ""
        } else if (ch === "\r") col = 0
        else if (ch === ESC) {
            const match = /^\[(\??[0-9;]*)([A-Za-z])/.exec(bytes.slice(i + 1))
            expect(match, `unknown escape at ${i}`).not.toBeNull()
            const [whole, args, op] = match as unknown as [string, string, string]
            if (op === "A") row = Math.max(0, row - Number(args || 1))
            else if (op === "K") lines[row] = (lines[row] ?? "").slice(0, col)
            else if (op === "J") {
                lines.length = row + 1
                lines[row] = (lines[row] ?? "").slice(0, col)
            } else if (op === "h" && args === "?25") cursor = true
            else if (op === "l" && args === "?25") cursor = false
            else expect(op, `unexpected escape ${args}${op}`).toBe("m")
            i += whole.length
        } else {
            const line = (lines[row] ?? "").padEnd(col, " ")
            lines[row] = line.slice(0, col) + ch + line.slice(col + 1)
            col++
        }
    }
    while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
    return { text: lines.map((line) => line.trimEnd()), cursor }
}

class FakeOut extends EventEmitter {
    bytes = ""
    constructor(
        public isTTY = true,
        public columns = 120,
        public rows = 40,
    ) {
        super()
    }
    write(chunk: string): boolean {
        this.bytes += chunk
        return true
    }
}
class FakeIn extends EventEmitter {
    isTTY = true
    raw = false
    paused = true
    setRawMode(on: boolean): void {
        this.raw = on
    }
    resume(): void {
        this.paused = false
    }
    pause(): void {
        this.paused = true
    }
}
const asOptions = (value: unknown) => value as PlayOptions

async function run(variant: Variant, options: { out?: FakeOut; input?: FakeIn; env?: Record<string, string | undefined>; json?: boolean; signals?: EventEmitter } = {}) {
    const out = options.out ?? new FakeOut()
    const signals = options.signals ?? new EventEmitter()
    const started = Date.now()
    const result = await play(variant, asOptions({ out, input: options.input ?? { isTTY: false }, env: options.env ?? HUMAN, json: options.json, platform: "darwin", signals }))
    return { out, result, signals, elapsed: Date.now() - started, screen: screenOf(out.bytes) }
}
const expectedStill = (variant: Variant) => paint(still(variant), { color: "true", unicode: true }).map((line) => line.replace(SGR, "").trimEnd())
const expectedMono = (variant: Variant) => screenOf(renderText(still(variant)).join("\n")).text

describe("the art gate", () => {
    const ask = (env: Record<string, string | undefined>, extra: object = {}) => decideArt({ env: { ...HUMAN, ...env }, isTTY: true, platform: "darwin", ...extra })

    it("art only for a person at an interactive terminal", () => {
        expect(ask({}).mode).toBe("animate")
        expect(ask({}, { isTTY: false }).mode).toBe("plain")
        expect(ask({}, { json: true }).mode).toBe("plain")
        expect(ask({ CI: "true" }).mode).toBe("plain")
        expect(ask({ CI: "1" }).mode).toBe("plain")
        expect(ask({ TERM: "dumb" }).mode).toBe("plain")
        for (const name of AGENT_ENV) expect(ask({ [name]: "1" }).mode, name).toBe("plain")
        expect(AGENT_ENV).toEqual(expect.arrayContaining(["CLAUDECODE", "CURSOR_AGENT", "CODEX_SANDBOX", "GEMINI_CLI", "AI_AGENT"]))
        expect([ask({ NO_COLOR: "1" }).mode, ask({ NO_COLOR: "1" }).color]).toEqual(["static", "none"])
        expect([ask({ NO_COLOR: "" }).mode, ask({ NO_COLOR: "" }).color]).toEqual(["static", "none"])
        expect(ask({ SPACEBOY_NO_MOTION: "1" }).mode).toBe("static")
        expect([ask({ TERM: "xterm", COLORTERM: undefined }).mode, ask({ TERM: "xterm", COLORTERM: undefined }).color]).toEqual(["static", "16"])
        expect([ask({ LANG: "C" }).mode, ask({ LANG: "C" }).unicode]).toEqual(["static", false])
        expect(ask({ TERM: "linux" }).unicode).toBe(false)
        // CI and agents win over everything else, NO_COLOR included.
        expect(ask({ CI: "1", NO_COLOR: "1" }).mode).toBe("plain")
        // Narrower than the art: today's output.
        expect(ask({}, { columns: 50, needColumns: 62 }).mode).toBe("plain")
        expect(ask({}, { columns: 63, needColumns: 62 }).mode).toBe("animate")
    })
})

describe("the art", () => {
    it("agents, pipes, CI, --json, TERM=dumb: nothing is written", async () => {
        for (const [, build] of ALL) {
            const cases = [{ out: new FakeOut(false) }, { json: true }, { env: { ...HUMAN, CI: "1" } }, { env: { ...HUMAN, TERM: "dumb" } }, { env: { ...HUMAN, CLAUDECODE: "1" } }]
            for (const options of cases) {
                const { out, result } = await run(build(), options)
                expect(result.mode).toBe("plain")
                expect(out.bytes).toBe("")
            }
        }
    })

    it("NO_COLOR: the still only, and not one escape code", async () => {
        for (const [id, build] of ALL) {
            const { out, elapsed } = await run(build(), { env: { ...HUMAN, NO_COLOR: "1" } })
            expect(out.bytes.includes(ESC), id).toBe(false)
            expect(screenOf(out.bytes).text).toEqual(expectedMono(build()))
            expect(elapsed).toBeLessThan(100)
        }
    })

    it("SPACEBOY_NO_MOTION=1: the still only, in colour, at once", async () => {
        for (const [, build] of ALL) {
            const { out, elapsed, result } = await run(build(), { env: { ...HUMAN, SPACEBOY_NO_MOTION: "1" } })
            expect(result.mode).toBe("static")
            expect(out.bytes.includes("\u001b[?25l") || /\u001b\[\d+A/.test(out.bytes)).toBe(false)
            expect(out.bytes).toContain("\u001b[38;2;200;245;60m")
            expect(elapsed).toBeLessThan(100)
        }
    })

    it("motion: under 2.5 s; the launch runs 1.5 to 2.5 s; the banner is still", () => {
        expect(duration(launch())).toBeLessThan(2500)
        expect(duration(launch())).toBeGreaterThanOrEqual(1500)
        expect(duration(banner())).toBe(0)
        expect(banner().frames).toHaveLength(1)
    })

    it("with or without motion the terminal ends on the same text, cursor visible, facts in order", async () => {
        for (const [id, build] of ALL) {
            const moving = await run(build())
            const quiet = await run(build(), { env: { ...HUMAN, SPACEBOY_NO_MOTION: "1" } })
            const bare = await run(build(), { env: { ...HUMAN, NO_COLOR: "1" } })
            expect(moving.result.mode).toBe("animate")
            expect(moving.out.bytes.includes("\u001b[?25l")).toBe(build().frames.length > 1)
            expect(moving.screen.text, id).toEqual(quiet.screen.text)
            expect(moving.screen.text, id).toEqual(screenOf(expectedStill(build()).join("\n")).text)
            expect(moving.screen.cursor).toBe(true)
            expect(moving.elapsed).toBeLessThan(2500 + 250)
            for (const screen of [moving.screen, quiet.screen, bare.screen]) {
                let from = 0
                for (const line of words(build()).filter((entry) => entry.trim() !== "")) {
                    const at = screen.text.findIndex((row, index) => index >= from && row.endsWith(line.trimEnd()))
                    expect(at, `${id}: missing "${line}"`).toBeGreaterThanOrEqual(from)
                    from = at
                }
            }
        }
    })

    it("the facts are on screen from the first frame, not after the motion", async () => {
        const out = new FakeOut()
        const input = new FakeIn()
        const done = play(launch(), asOptions({ out, input, env: HUMAN, platform: "darwin", signals: new EventEmitter() }))
        await new Promise((resolve) => setTimeout(resolve, 30))
        const first = screenOf(out.bytes).text.join("\n")
        for (const line of words(launch()).slice(0, 3)) expect(first).toContain(line)
        input.emit("data", Buffer.from("q"))
        await done
    })

    it("any key skips to the still and gives stdin back", async () => {
        const input = new FakeIn()
        setTimeout(() => input.emit("data", Buffer.from(" ")), 120)
        const { screen, elapsed, result } = await run(launch(), { input })
        expect(elapsed).toBeLessThan(400)
        expect(result.skipped).toBe(true)
        expect(screen.text).toEqual(screenOf(expectedStill(launch()).join("\n")).text)
        expect([screen.cursor, input.raw, input.paused, input.listenerCount("data")]).toEqual([true, false, true, 0])
    })

    it("Ctrl-C (raw byte or SIGINT): cursor back, still on screen, nothing left listening", async () => {
        const input = new FakeIn()
        setTimeout(() => input.emit("data", Buffer.from([3])), 150)
        const byKey = await run(launch(), { input })
        expect(byKey.result.interrupted).toBe(true)
        expect(byKey.out.bytes.endsWith("\u001b[?25h")).toBe(true)
        expect(byKey.screen.text).toEqual(screenOf(expectedStill(launch()).join("\n")).text)
        expect([input.raw, input.paused]).toEqual([false, true])

        const signals = new EventEmitter()
        setTimeout(() => signals.emit("SIGINT"), 150)
        const bySignal = await run(launch(), { signals })
        expect(bySignal.result.interrupted).toBe(true)
        expect(bySignal.out.bytes.endsWith("\u001b[?25h")).toBe(true)
        expect(bySignal.screen.text).toEqual(screenOf(expectedStill(launch()).join("\n")).text)
        expect(["SIGINT", "SIGTERM", "exit"].map((name) => signals.listenerCount(name))).toEqual([0, 0, 0])
    })

    it("a terminal narrower than the art gets nothing (today's output); a short one gets the still", async () => {
        for (const [id, build] of ALL) {
            const need = size(build())
            for (const columns of [need.cols, 60, 40, 10]) {
                if (columns > need.cols) continue
                const { out, result } = await run(build(), { out: new FakeOut(true, columns, 40) })
                expect(result.mode, `${id} at ${columns}`).toBe("plain")
                expect(out.bytes).toBe("")
            }
            const { result: fits } = await run(build(), { out: new FakeOut(true, need.cols + 1, need.rows + 1) })
            expect(fits.mode).toBe("animate")
            const short = await run(build(), { out: new FakeOut(true, 120, need.rows) })
            expect(short.result.mode).toBe("static")
            expect(short.out.bytes.includes("\u001b[?25l")).toBe(false)
            for (const line of words(build())) expect(short.screen.text.some((row) => row.endsWith(line.trimEnd()))).toBe(true)
        }
    })

    it("16-colour terminals: the still, in basic colours only", async () => {
        for (const [, build] of ALL) {
            const { out, result } = await run(build(), { env: { TERM: "xterm", LANG: "en_US.UTF-8" } })
            expect(result.mode).toBe("static")
            const codes = [...out.bytes.matchAll(/\u001b\[([0-9;]*)m/g)].flatMap((match) => match[1]!.split(";")).map(Number)
            expect(codes.length).toBeGreaterThan(0)
            for (const code of codes) expect([0, 1, 2].includes(code) || (code >= 30 && code <= 37) || (code >= 40 && code <= 47) || (code >= 90 && code <= 107), `SGR ${code}`).toBe(true)
        }
    })

    it("no Unicode locale: the still in ASCII art", async () => {
        for (const [, build] of ALL) {
            const { out, result, screen } = await run(build(), { env: { TERM: "xterm-256color", LANG: "C" } })
            expect(result.mode).toBe("static")
            expect(BLOCKS.test(out.bytes)).toBe(false)
            expect(screen.text.some((row) => row.includes("#"))).toBe(true)
        }
    })

    it("256-colour terminals use the CLI's lime and orange (191, 202)", () => {
        const bytes = paint(still(banner()), { color: "256", unicode: true }).join("\n")
        expect(bytes).toContain("\u001b[38;5;191m")
        const launched = paint(still(launch()), { color: "256", unicode: true }).join("\n")
        expect(launched).toContain("38;5;202")
    })

    it("no emoji anywhere; one closing line of voice", () => {
        for (const [, build] of ALL) expect(/\p{Extended_Pictographic}/u.test(expectedStill(build()).join("\n").replaceAll("✔", ""))).toBe(false)
        expect(words(launch()).filter((line) => line.trim() !== "")).toEqual([
            "✔ Published to production",
            "  4f9c2e1 · 1m 48s",
            "  Live: https://bookings.tidepool.example",
            "  No pilot. Your agent flew it.",
        ])
    })

    it("the banner keeps the shipped quickstart, word for word, under the art", () => {
        const shipped = renderBanner("9.9.9").split("\n")
        const mine = renderText(still(banner()))
        expect(mine.slice(9)).toEqual(shipped.slice(5).map((line) => line.trimEnd()))
        expect(mine[0]).toBe("")
        expect(mine.join("\n")).toContain("v9.9.9")
    })

    it("uses Node built-ins only", async () => {
        const { readFileSync } = await import("node:fs")
        for (const file of ["art.ts", "motion.ts", "artHooks.ts"]) {
            const imports = [...readFileSync(join(import.meta.dirname, "..", "src", file), "utf8").matchAll(/from "([^"]+)"/g)].map((match) => match[1]!)
            for (const name of imports) expect(name.startsWith("./") || name.startsWith("node:"), `${file} imports ${name}`).toBe(true)
        }
    })
})

// ------------------------------------------------- a real pseudo-terminal
const python = spawnSync("python3", ["--version"]).status === 0
const here = import.meta.dirname
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !AGENT_ENV.includes(name) && !["CI", "NO_COLOR", "SPACEBOY_NO_MOTION"].includes(name) && !name.startsWith("CLAUDE"))) as Record<string, string>

// Wall-clock timing through a real pseudo-terminal is not reliable on shared CI runners (it can fail
// on loaded machines while passing locally), so this suite runs on a
// developer's machine only. The same rules are covered above with a fake terminal and clock.
describe.skipIf(!python || !!process.env.CI)("real terminal (pty): the built CLI, bare, with SPACEBOY_DEMO_ART", () => {
    let dist = ""
    let ready = false
    const build = () => {
        if (!ready) {
            dist = mkdtempSync(join(here, "..", ".pty-build-"))
            execFileSync(process.execPath, [join(here, "..", "node_modules", "typescript", "bin", "tsc"), "-p", join(here, "..", "tsconfig.json"), "--outDir", dist], { stdio: "pipe" })
            ready = true
        }
    }
    const pty = (args: { cols?: number; rows?: number; send?: string; delay?: number; env?: Record<string, string> }) => {
        build()
        const stdout = execFileSync("python3", [join(here, "ptytest.py"), String(args.cols ?? 100), String(args.rows ?? 30), args.send ?? "-", String(args.delay ?? 0), "--", process.execPath, join(dist, "index.js")], {
            env: { ...clean, TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8", SPACEBOY_CONFIG_PATH: join(dist, "config.json"), ...args.env },
            encoding: "utf8",
        })
        const result = JSON.parse(stdout) as { hex: string; exit: number; seconds: number; cooked: boolean }
        const bytes = Buffer.from(result.hex, "hex").toString("utf8").replaceAll("\r\n", "\n")
        return { ...result, bytes, screen: screenOf(bytes) }
    }

    it("plays the launch, ends on the still, cursor shown, terminal left cooked", () => {
        const ran = pty({ env: { SPACEBOY_DEMO_ART: "launch" } })
        expect(ran.bytes.startsWith("\u001b[?25l") && ran.bytes.endsWith("\u001b[?25h")).toBe(true)
        expect(ran.screen.text.join("\n")).toContain("No pilot. Your agent flew it.")
        expect([ran.exit, ran.cooked]).toEqual([0, true])
        expect(ran.seconds).toBeLessThan(2.5 + 0.8)
    })

    it("a key skips; Ctrl-C leaves the cursor and terminal restored", () => {
        const skipped = pty({ env: { SPACEBOY_DEMO_ART: "launch" }, send: "20", delay: 500 })
        // Relative to a full run on the same machine, so process start-up on a
        // slow runner cancels out: a key at 0.5 s saves the rest of the planned
        // launch (its exact length is pinned above), less generous slack.
        const full = pty({ env: { SPACEBOY_DEMO_ART: "launch" } })
        const planned = duration(launch()) / 1000
        expect(full.seconds - skipped.seconds).toBeGreaterThan(planned - 0.5 - 0.6)
        expect([skipped.exit, skipped.cooked, skipped.screen.cursor]).toEqual([0, true, true])
        const stopped = pty({ env: { SPACEBOY_DEMO_ART: "launch" }, send: "03", delay: 700 })
        expect([stopped.cooked, stopped.screen.cursor]).toEqual([true, true])
        expect(stopped.bytes.endsWith("\u001b[?25h")).toBe(true)
        expect(stopped.screen.text.join("\n")).toContain("No pilot. Your agent flew it.")
    })

    it("bare `spaceboy` shows the banner art; NO_COLOR, no-motion, CI, agents and a narrow window as specified", () => {
        const shown = pty({})
        expect(shown.screen.text.join("\n")).toContain("$ spaceboy login")
        expect(shown.bytes).toContain("\u001b[38;2;200;245;60m")
        expect(pty({ env: { NO_COLOR: "1" } }).bytes.includes(ESC)).toBe(false)
        const today = (env: Record<string, string>, cols = 100) => pty({ env, cols }).bytes
        const plain = renderBanner(JSON.parse(execFileSync(process.execPath, ["-e", "console.log(JSON.stringify(require('./package.json').version))"], { cwd: join(here, "..") }).toString()))
        for (const [env, cols] of [[{ CI: "true" }, 100], [{ CLAUDECODE: "1" }, 100], [{ TERM: "dumb" }, 100], [{}, 50]] as const) {
            const bytes = today(env, cols)
            const lines = (text: string) => text.replace(SGR, "").split("\n").map((line) => line.trimEnd()).join("\n").trimEnd()
            expect(lines(bytes)).toBe(lines(plain))
            expect(bytes.includes("\u001b[?25l")).toBe(false)
        }
    })

    afterAll(() => {
        if (dist !== "") rmSync(dist, { recursive: true, force: true })
    })
})
