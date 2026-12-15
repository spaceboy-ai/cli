import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { CLI_VERSION, compareVersions } from "../src/version.js"

/** Versions already on npm (tagged cli-v<version>); the next release must be newer. */
const PUBLISHED = ["0.3.1", "0.5.0", "0.6.0", "0.7.0", "0.8.0", "0.9.0", "0.10.0", "0.11.0", "0.11.1", "0.11.2", "0.11.3"]

describe("CLI version", () => {
    const root = join(import.meta.dirname, "..")

    it("is newer than every published version, and package.json, the lockfile and the changelog agree", () => {
        for (const published of PUBLISHED) {
            expect(compareVersions(CLI_VERSION, published), `vs ${published}`).toBeGreaterThan(0)
        }
        expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe(CLI_VERSION)
        const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"))
        expect(lock.version).toBe(CLI_VERSION)
        expect(lock.packages[""].version).toBe(CLI_VERSION)
        const firstHeading = readFileSync(join(root, "CHANGELOG.md"), "utf8").match(/^## (.+)$/m)?.[1]
        expect(firstHeading).toMatch(new RegExp(`^${CLI_VERSION.replace(/\./g, "\\.")} \\((unreleased|\\d{4}-\\d{2}-\\d{2})\\)$`))
    })
})
