import { bold, dim, lime, limeOverOrange } from "./style.js"

/**
 * The pixel rocket (the Spaceboy mark, identity direction 4; master SVG
 * web/app/scripts/brand/spaceboy-rocket.svg), two rows of cells to a line
 * with half blocks. "o" is a cell whose lower half is the orange porthole
 * or flame; without colour it reads as a gap.
 */
const rocket = ["  ▄█▄  ", " ██o██ ", " █████ ", "█▀▀o▀▀█"]

function paintRocketLine(line: string): string {
    return line
        .split(/(o)/)
        .map((part) => (part === "o" ? limeOverOrange("▀") : part.length > 0 ? lime(part) : part))
        .join("")
}

/**
 * The bare `spaceboy` invocation greets humans with a banner and quickstart
 * instead of commander's terse usage error. Everything goes to stdout: this
 * path is never machine-parsed (agents always pass a command). It reads like
 * the terminal session on spaceboy.ai: the mark and lowercase name, the
 * descriptor, then commands behind a lime `$`, their notes dimmed. No emoji;
 * colour only on an interactive terminal without NO_COLOR (style.ts).
 */
export function renderBanner(version: string): string {
    const beside = ["", bold("spaceboy"), dim(`v${version}`), ""]
    const art = rocket.map((line, index) => `  ${paintRocketLine(line)}   ${beside[index]}`.trimEnd()).join("\n")

    const quickstart: Array<[command: string, hint: string]> = [
        ["spaceboy login", "approve in the browser; works before you have an account"],
        ["spaceboy start", "a project and its full-stack starter, in a new folder"],
        ["spaceboy push", "ship the committed code to development"],
        ["spaceboy deploy --target production", "publish it"],
    ]
    const commandWidth = Math.max(...quickstart.map(([command]) => command.length))
    const prompt = lime("$")
    const quickstartRows = quickstart.map(
        ([command, hint]) => `  ${prompt} ${command.padEnd(commandWidth)}  ${dim(hint)}`,
    )

    const rows: string[] = [
        "",
        art,
        "",
        `  ${bold("Your agent builds it. Spaceboy runs it.")}`,
        `  ${dim("The CLI for agents to build and host full-stack apps.")}`,
        "",
        ...quickstartRows,
        "",
        `  ${dim("Every command:")} spaceboy --help ${dim("· one command:")} spaceboy <command> --help`,
        `  ${dim("Non-interactive, --json output, meaningful exit codes. Docs for agents:")} https://spaceboy.ai/llms.txt`,
        "",
    ]
    return rows.join("\n")
}
