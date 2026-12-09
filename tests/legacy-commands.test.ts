import { describe, expect, it } from "vitest"
import { renderBanner } from "../src/banner.js"
import { buildProgram, LEGACY_COMMANDS } from "../src/program.js"

describe("commands of Spaceboy's earlier product", () => {
    it("stay registered, so scripts that call them keep working", () => {
        const names = buildProgram().commands.map((command) => command.name())
        for (const legacy of LEGACY_COMMANDS) {
            expect(names, legacy).toContain(legacy)
        }
    })

    it("are not listed in `spaceboy --help`; the agent-facing commands are", () => {
        const help = buildProgram().helpInformation()
        const listed = help
            .split("\n")
            .map((line) => /^ {2}([a-z-]+)/.exec(line)?.[1])
            .filter((name): name is string => name !== undefined)
        for (const legacy of LEGACY_COMMANDS) {
            expect(listed, legacy).not.toContain(legacy)
        }
        for (const current of ["login", "start", "init", "push", "deploy", "billing", "secrets", "logs", "db", "build"]) {
            expect(listed, current).toContain(current)
        }
    })

    it("are not what the banner suggests", () => {
        const banner = renderBanner("0.0.0")
        expect(banner).toContain("spaceboy start")
        expect(banner).not.toMatch(/setup start|agent message|AI engineering team/)
    })
})
