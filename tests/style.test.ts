import { afterEach, describe, expect, it } from "vitest"
import { renderBanner } from "../src/banner.js"
import { glyphs, lime } from "../src/style.js"

const savedTty = process.stdout.isTTY
const savedNoColor = process.env["NO_COLOR"]
const savedTerm = process.env["TERM"]

afterEach(() => {
    process.stdout.isTTY = savedTty
    if (savedNoColor === undefined) delete process.env["NO_COLOR"]
    else process.env["NO_COLOR"] = savedNoColor
    if (savedTerm === undefined) delete process.env["TERM"]
    else process.env["TERM"] = savedTerm
})

describe("house-style colour", () => {
    it("on an interactive terminal: lime for the $ glyphs, the mark and the success tick; no red, no emoji", () => {
        process.stdout.isTTY = true
        delete process.env["NO_COLOR"]
        process.env["TERM"] = "xterm-256color"
        const banner = renderBanner("0.7.0")
        expect(banner).toContain(lime("$"))
        expect(banner).toContain("\u001b[38;5;191m")
        expect(banner).not.toMatch(/\u001b\[(9[1-6]|3[1-6])m/)
        expect(banner).not.toMatch(/\p{Extended_Pictographic}/u)
        expect(glyphs.ok()).toBe("\u001b[38;5;191m✔\u001b[39m")
        expect(glyphs.fail()).toBe("\u001b[1m✖\u001b[22m")
    })

    it("NO_COLOR, TERM=dumb and piped output get plain text", () => {
        process.stdout.isTTY = true
        process.env["NO_COLOR"] = "1"
        expect(renderBanner("0.7.0")).not.toContain("\u001b[")
        delete process.env["NO_COLOR"]
        process.env["TERM"] = "dumb"
        expect(glyphs.ok()).toBe("✔")
        process.env["TERM"] = "xterm"
        process.stdout.isTTY = false
        expect(renderBanner("0.7.0")).not.toContain("\u001b[")
    })
})
