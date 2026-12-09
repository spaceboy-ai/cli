// Terminal artwork for the Spaceboy CLI: the frames. Pure data and functions,
// no I/O. Two pieces only, both drawn from the Spaceboy pixel rocket (the 7x8
// mark and a side-on rocket with an empty pilot seat):
//   banner-a  the mark at double size on a sparse starfield (still)
//   launch-b  the rocket glides in, idles over "empty seat", burns away
// A picture is a grid of pixels, two to a terminal row (half blocks), so a
// pixel is roughly square. See motion.ts for the gate and the player.

export interface Colour {
    hex: string
    x256: number
    x16: number
    /** How a pixel reads with NO_COLOR: a solid block, a shade, or nothing. */
    mono: "solid" | "shade" | "none"
}

/** hex: exact brand colour; x256: nearest 256-colour entry (191/202 match style.ts); x16: fallback. */
export const PALETTE: Record<string, Colour> = {
    L: { hex: "#c8f53c", x256: 191, x16: 92, mono: "solid" },
    D: { hex: "#9cc41f", x256: 148, x16: 32, mono: "solid" },
    O: { hex: "#ff5a1f", x256: 202, x16: 91, mono: "shade" },
    Y: { hex: "#ffd23f", x256: 221, x16: 93, mono: "shade" },
    C: { hex: "#ece8da", x256: 254, x16: 97, mono: "solid" },
    K: { hex: "#1b1a16", x256: 234, x16: 30, mono: "none" },
    G: { hex: "#5d5a50", x256: 241, x16: 90, mono: "none" },
    S: { hex: "#8a8678", x256: 245, x16: 37, mono: "none" },
    s: { hex: "#4a4740", x256: 239, x16: 90, mono: "none" },
    W: { hex: "#a09c8c", x256: 247, x16: 37, mono: "none" },
    w: { hex: "#5d5a50", x256: 241, x16: 90, mono: "none" },
    g: { hex: "#6f8a22", x256: 100, x16: 32, mono: "none" },
}

type Key = string | null
export type Style = "b" | "d" | "l" | null
export type Cell = { top: Key; bot: Key; ch?: undefined; st?: undefined } | { ch: string; st: Style; top?: undefined; bot?: undefined }
export type Grid = Cell[][]
export interface Segment {
    t: string
    st: Style
}
export type Line = Segment[]
export interface Frame {
    art: Grid
    text: Line[]
    ms: number
}
export interface Variant {
    id: "banner-a" | "launch-b"
    kind: "banner" | "launch"
    frames: Frame[]
}
export interface Mode {
    color: "none" | "true" | "256" | "16"
    unicode: boolean
}

const MARK = ["...L...", "..LLL..", ".LLLLL.", ".LLOLL.", ".LLLLL.", ".LLLLL.", "LLLLLLL", "L..O..L"]
const MARK2 = MARK.flatMap((row) => {
    const wide = row.replace(/./g, "$&$&")
    return [wide, wide]
})
const GLIDER = [
    "....LLL.....................",
    "....LLLL....................",
    ".....LLLL...................",
    ".....LLLLLLLLLLLLLLLLL......",
    "....LLLLLCCCCCCCCCLLLLLL....",
    "....LLLLLCKKKKKCKCLLLLLLLL..",
    "....LLLLLCKGKKKCKCLLLLLLLLL.",
    "....LLLLLCKGKKKCKCLLLLLLLLL.",
    "....LLLLLCKGGGKKKCLLLLLLLL..",
    "....LLLLLCCCCCCCCCLLLLLL....",
    ".....DDDDDDDDDDDDDDDDD......",
    ".....LLLL...................",
    "....LLLL....................",
    "....LLL.....................",
]

// ----------------------------------------------------------------- canvas
interface Canvas {
    cols: number
    rows: number
    px: Key[]
    text: Map<string, { ch: string; st: Style }>
}
const canvas = (cols: number, rows: number): Canvas => ({ cols, rows, px: new Array<Key>(cols * rows * 2).fill(null), text: new Map() })
function put(c: Canvas, x: number, y: number, key: Key): void {
    x = Math.round(x)
    y = Math.round(y)
    if (x >= 0 && x < c.cols && y >= 0 && y < c.rows * 2) c.px[y * c.cols + x] = key
}
function rect(c: Canvas, x: number, y: number, w: number, h: number, key: Key): void {
    for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) put(c, x + dx, y + dy, key)
}
function blit(c: Canvas, sprite: string[], x: number, y: number): void {
    sprite.forEach((row, dy) => {
        for (let dx = 0; dx < row.length; dx++) if (row[dx] !== ".") put(c, x + dx, y + dy, row[dx]!)
    })
}
function label(c: Canvas, col: number, row: number, string: string, st: Style): void {
    for (let i = 0; i < string.length; i++) c.text.set(`${row},${col + i}`, { ch: string[i]!, st })
}
function cells(c: Canvas): Grid {
    const out: Grid = []
    for (let row = 0; row < c.rows; row++) {
        const line: Cell[] = []
        for (let col = 0; col < c.cols; col++) {
            const overlay = c.text.get(`${row},${col}`)
            if (overlay && overlay.ch !== " ") line.push({ ch: overlay.ch, st: overlay.st })
            else line.push({ top: c.px[row * 2 * c.cols + col] ?? null, bot: c.px[(row * 2 + 1) * c.cols + col] ?? null })
        }
        out.push(line)
    }
    return out
}

/** A fixed, sparse scatter (deterministic: the same sky every run). */
function scatter(count: number, cols: number, pxRows: number, seed: number): Array<{ x: number; y: number; bright: boolean }> {
    let state = seed
    const next = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const stars = []
    for (let i = 0; i < count; i++) stars.push({ x: Math.floor(next() * cols), y: Math.floor(next() * pxRows), bright: next() < 0.3 })
    return stars
}

// ------------------------------------------------------------------- text
const seg = (t: string, st: Style = null): Segment => ({ t, st })

export interface LaunchFacts {
    commit?: string | undefined
    took?: string | undefined
    url: string
}

/** The facts of a production publish, then one closing line of voice. */
function launchText(facts: LaunchFacts, voice: string): Line[] {
    const detail = [facts.commit, facts.took].filter((part): part is string => part !== undefined && part !== "").join(" · ")
    return [
        [seg("✔", "l"), seg(" "), seg("Published to production", "b")],
        detail === "" ? [] : [seg(`  ${detail}`, "d")],
        [seg("  Live: "), seg(facts.url)],
        [],
        [seg(`  ${voice}`, "l")],
    ]
}

/** The quickstart under the banner: the words of banner.ts, unchanged. */
function bannerText(): Line[] {
    const quickstart: Array<[string, string]> = [
        ["spaceboy login", "approve in the browser; works before you have an account"],
        ["spaceboy start", "a project and its full-stack starter, in a new folder"],
        ["spaceboy push", "ship the committed code to development"],
        ["spaceboy deploy --target production", "publish it"],
    ]
    const width = Math.max(...quickstart.map(([command]) => command.length))
    return [
        [],
        [seg("  "), seg("Your agent builds it. Spaceboy runs it.", "b")],
        [seg("  "), seg("The CLI for agents to build and host full-stack apps.", "d")],
        [],
        ...quickstart.map(([command, hint]): Line => [seg("  "), seg("$", "l"), seg(` ${command.padEnd(width)}  `), seg(hint, "d")]),
        [],
        [seg("  "), seg("Every command:", "d"), seg(" spaceboy --help "), seg("· one command:", "d"), seg(" spaceboy <command> --help")],
        [seg("  "), seg("Non-interactive, --json output, meaningful exit codes. Docs for agents:", "d"), seg(" https://spaceboy.ai/llms.txt")],
        [],
    ]
}

// ------------------------------------------------------------- flame bits
/** Flame behind the side-on rocket: orange block, yellow tongue (as in the ads). */
function flameSide(c: Canvas, x: number, y: number, power: number, flicker: boolean): void {
    const orange = power === 0 ? 2 : power === 1 ? 4 : 6
    const tongue = power === 0 ? 0 : power === 1 ? 3 : 6
    const shift = flicker ? 1 : 0
    rect(c, x + 4 - orange + shift, y + 5, orange - shift, 4, "O")
    if (tongue > 0) rect(c, x + 4 - orange - tongue / 2 + shift, y + 6, tongue, 2, "Y")
}

// --------------------------------------------------------------- launch-b
function launchB(facts: LaunchFacts): Variant {
    const COLS = 72
    const ROWS = 8
    const streaks = scatter(9, COLS, 14, 7).map((s, i) => ({ ...s, len: 3 + (i % 3) * 2 }))
    const stars = scatter(7, COLS, 14, 23)
    const text = (voice: boolean): Line[] => {
        const lines = launchText(facts, "No pilot. Your agent flew it.")
        if (!voice) lines[4] = []
        return lines
    }
    let drift = 0
    const draw = ({ x, power, flicker, speed, tag }: { x: number; power: number; flicker: boolean; speed: number; tag: boolean }): Grid => {
        drift += speed
        const c = canvas(COLS, ROWS)
        stars.forEach((s) => put(c, (((s.x - Math.floor(drift / 6)) % COLS) + COLS) % COLS, s.y, s.bright ? "S" : "s"))
        streaks.forEach((s) => {
            const sx = (((s.x - drift) % (COLS + 8)) + COLS + 8) % (COLS + 8)
            if (sx > x - 10 && sx - s.len < x + 30) return
            rect(c, sx - s.len, s.y, s.len, 1, "g")
        })
        flameSide(c, x, 0, power, flicker)
        blit(c, GLIDER, x, 0)
        if (tag) label(c, x + 12, 7, "^ empty seat", "d")
        return cells(c)
    }
    const frames: Frame[] = []
    const glide = [-26, -16, -8, -2, 3, 7, 10, 12, 13, 14]
    glide.forEach((x, i) => frames.push({ art: draw({ x, power: i < 6 ? 1 : 0, flicker: i % 2 === 1, speed: 4, tag: false }), text: text(false), ms: 70 }))
    for (let i = 0; i < 4; i++) frames.push({ art: draw({ x: 14, power: 0, flicker: i % 2 === 0, speed: 1, tag: i >= 1 }), text: text(false), ms: 110 })
    const burn = [15, 17, 20, 24, 29, 34, 38, 40]
    burn.forEach((x, i) => frames.push({ art: draw({ x, power: 2, flicker: i % 2 === 1, speed: 6, tag: true }), text: text(false), ms: 70 }))
    frames.push({ art: draw({ x: 40, power: 2, flicker: false, speed: 3, tag: true }), text: text(true), ms: 0 })
    return { id: "launch-b", kind: "launch", frames }
}

// ---------------------------------------------------------------- banner-a
function bannerA(version: string): Variant {
    const COLS = 62
    const c = canvas(COLS, 8)
    scatter(16, COLS - 20, 16, 5).forEach((s) => put(c, s.x + 20, s.y, s.bright ? "S" : "s"))
    put(c, 1, 3, "s")
    put(c, 18, 1, "s")
    blit(c, MARK2, 3, 0)
    rect(c, 21, 6, 14, 4, null)
    label(c, 22, 3, "spaceboy", "b")
    label(c, 22, 4, `v${version}`, "d")
    return { id: "banner-a", kind: "banner", frames: [{ art: cells(c), text: bannerText(), ms: 0 }] }
}

export const buildBanner = bannerA
export const buildLaunch = launchB

/** Milliseconds of motion (the last frame is the still; it holds no time). */
export function duration(variant: Variant): number {
    return variant.frames.reduce((sum, frame) => sum + frame.ms, 0)
}

// ------------------------------------------------------------ composition
const textCells = (line: Line): Cell[] => line.flatMap((segment) => [...segment.t].map((ch): Cell => ({ ch, st: segment.st })))

function trimRow(row: Cell[]): Cell[] {
    let end = row.length
    while (end > 0) {
        const cell = row[end - 1]!
        const empty = cell.ch !== undefined ? cell.ch === " " : cell.top === null && cell.bot === null
        if (!empty) break
        end--
    }
    return row.slice(0, end)
}

/** One frame as full rows of cells: the art, then its text below. A banner leads with one blank row. */
export function compose(variant: Variant, frame: Frame): Grid {
    const rows: Grid = []
    if (variant.kind === "banner") rows.push([])
    rows.push(...frame.art, ...frame.text.map(textCells))
    return rows.map(trimRow)
}

/** Columns and rows the animation needs (art only: long text wraps as it does today). */
export function size(variant: Variant): { cols: number; rows: number } {
    let cols = 0
    let rows = 0
    for (const frame of variant.frames) {
        rows = Math.max(rows, compose(variant, frame).length)
        for (const row of frame.art) cols = Math.max(cols, trimRow(row).length)
    }
    return { cols, rows }
}

/** The still: the last frame, in full. */
export function still(variant: Variant): Grid {
    return compose(variant, variant.frames[variant.frames.length - 1]!)
}

/** Text lines of the final frame as plain strings: what must not change between modes. */
export function words(variant: Variant): string[] {
    return variant.frames[variant.frames.length - 1]!.text.map((line) => line.map((segment) => segment.t).join(""))
}

// ---------------------------------------------------------------- resolve
export interface Glyph {
    ch: string
    fg: string | null
    bg: string | null
    st: "b" | "d" | null
}
const ASCII: Record<string, string> = { "█": "#", "▀": '"', "▄": "_", "░": ":" }

export function resolve(cell: Cell, mode: Mode): Glyph {
    if (cell.ch !== undefined) {
        const colour = mode.color === "none" ? null : cell.st
        return { ch: cell.ch, fg: colour === "l" ? "L" : null, bg: null, st: colour === "b" || colour === "d" ? colour : null }
    }
    const { top, bot } = cell
    if (top === null && bot === null) return { ch: " ", fg: null, bg: null, st: null }
    if (mode.color === "none" || !mode.unicode) {
        const kind = (key: Key) => (key === null ? "none" : mode.color === "none" ? PALETTE[key]!.mono : "solid")
        const [t, b] = [kind(top), kind(bot)]
        let ch = " "
        if (t === "solid" && b === "solid") ch = "█"
        else if (t === "solid") ch = "▀"
        else if (b === "solid") ch = "▄"
        else if (t === "shade" || b === "shade") ch = "░"
        if (!mode.unicode) ch = ASCII[ch] ?? ch
        return { ch, fg: mode.color === "none" || ch === " " ? null : (top ?? bot), bg: null, st: null }
    }
    if (top === bot) return { ch: "█", fg: top, bg: null, st: null }
    if (bot === null) return { ch: "▀", fg: top, bg: null, st: null }
    if (top === null) return { ch: "▄", fg: bot, bg: null, st: null }
    return { ch: "▀", fg: top, bg: bot, st: null }
}

export function renderText(grid: Grid): string[] {
    const mode: Mode = { color: "none", unicode: true }
    return grid.map((row) => row.map((cell) => resolve(cell, mode).ch).join("").trimEnd())
}
