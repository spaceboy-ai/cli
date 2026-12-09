import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runCli } from "../src/program.js"
import { checkStoreFolder, readImageInfo } from "../src/storeCheck.js"

/** A PNG header (signature + IHDR) is all the checker reads. */
function png(width: number, height: number, alpha = false): Buffer {
    const header = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
    header.writeUInt32BE(13, 8)
    header.write("IHDR", 12, "ascii")
    header.writeUInt32BE(width, 16)
    header.writeUInt32BE(height, 20)
    header[24] = 8
    header[25] = alpha ? 6 : 2
    return header
}

/** SOI, an APP0 segment, then SOF0 with the dimensions. */
function jpeg(width: number, height: number): Buffer {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00])
    const sof = Buffer.alloc(19)
    sof.writeUInt16BE(0xffc0, 0)
    sof.writeUInt16BE(17, 2)
    sof[4] = 8
    sof.writeUInt16BE(height, 5)
    sof.writeUInt16BE(width, 7)
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof])
}

let repo: string

function put(path: string, contents: string | Buffer): void {
    const full = join(repo, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, contents)
}

function json(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`
}

function validStore(): void {
    put("store/app.json", json({ version: "1.2.0" }))
    put("store/ios/app.json", json({
        primaryLocale: "en-US",
        primaryCategory: "PRODUCTIVITY",
        copyright: "2026 Example Inc.",
        contentRightsDeclaration: "DOES_NOT_USE_THIRD_PARTY_CONTENT",
        usesNonExemptEncryption: false,
        ageRating: { violenceCartoonOrFantasy: "NONE" },
    }))
    put("store/ios/review.json", json({
        contactFirstName: "Ada",
        contactLastName: "Lovelace",
        contactPhone: "+1 555 0100",
        contactEmail: "review@example.com",
        demoAccountRequired: true,
        demoAccountName: "review@example.com",
        demoAccountPasswordSecret: "STORE_REVIEW_PASSWORD",
        notes: "Sign in with the demo account.",
    }))
    put("store/ios/en-US/name.txt", "Field Notes\n")
    put("store/ios/en-US/description.txt", "Write things down.\n")
    put("store/ios/en-US/keywords.txt", "notes,journal,field\n")
    put("store/ios/en-US/support_url.txt", "https://example.com/support\n")
    put("store/ios/en-US/privacy_url.txt", "https://example.com/privacy\n")
    put("store/ios/en-US/screenshots/iphone-6.9/01.png", png(1320, 2868))
    put("store/ios/en-US/screenshots/ipad-13/01.jpg", jpeg(2064, 2752))
    put("store/android/app.json", json({ defaultLanguage: "en-US", contactEmail: "hello@example.com", track: "production", rolloutFraction: 0.1 }))
    put("store/android/en-US/title.txt", "Field Notes")
    put("store/android/en-US/short_description.txt", "Write things down.")
    put("store/android/en-US/full_description.txt", "Write things down, anywhere.")
    put("store/android/en-US/images/phone/01.png", png(1080, 1920))
    put("store/android/en-US/images/phone/02.png", png(1080, 1920))
    put("store/android/en-US/images/feature_graphic.png", png(1024, 500))
    put("store/android/en-US/images/icon.png", png(512, 512, true))
}

describe("store check", () => {
    beforeEach(() => {
        repo = mkdtempSync(join(tmpdir(), "spaceboy-store-test-"))
    })

    afterEach(() => {
        vi.restoreAllMocks()
        rmSync(repo, { recursive: true, force: true })
    })

    it("accepts a complete store/ folder and lists the steps only a person can do", async () => {
        validStore()
        const result = await checkStoreFolder(repo)
        expect(result.issues).toEqual([])
        expect(result.ok).toBe(true)
        expect(result.version).toBe("1.2.0")
        expect(result.platforms.ios).toEqual({ present: true, locales: ["en-US"], screenshots: 2 })
        expect(result.platforms.android.screenshots).toBe(2)
        expect(result.manualSteps.map((step) => step.platform)).toContain("ios")
        expect(result.manualSteps.some((step) => step.step.includes("App Privacy"))).toBe(true)
        expect(result.manualSteps.some((step) => step.step.includes("Data safety"))).toBe(true)
    })

    it("names the file and rule for each problem", async () => {
        validStore()
        put("store/app.json", json({ version: "v1" }))
        put("store/ios/en-US/name.txt", "An app name that is far too long for the store")
        put("store/ios/en-US/keywords.txt", "ab,notes")
        put("store/ios/en-US/support_url.txt", "example.com/support")
        put("store/ios/en-US/screenshots/iphone-6.9/02.png", png(1170, 2532, true))
        put("store/ios/review.json", json({
            contactFirstName: "Ada",
            contactLastName: "Lovelace",
            contactPhone: "+1",
            contactEmail: "not-an-email",
            demoAccountRequired: true,
            demoAccountName: "x",
            demoAccountPassword: "hunter2",
        }))
        put("store/android/en-US/images/feature_graphic.png", png(1000, 500))

        const result = await checkStoreFolder(repo)
        const codes = result.issues.map((issue) => `${issue.code} ${issue.path}`)

        expect(result.ok).toBe(false)
        expect(codes).toContain("VERSION_INVALID store/app.json")
        expect(codes).toContain("TEXT_TOO_LONG store/ios/en-US/name.txt")
        expect(codes).toContain("KEYWORD_TOO_SHORT store/ios/en-US/keywords.txt")
        expect(codes).toContain("URL_INVALID store/ios/en-US/support_url.txt")
        expect(codes).toContain("SCREENSHOT_SIZE store/ios/en-US/screenshots/iphone-6.9/02.png")
        expect(codes).toContain("SCREENSHOT_ALPHA store/ios/en-US/screenshots/iphone-6.9/02.png")
        expect(codes).toContain("REVIEW_EMAIL_INVALID store/ios/review.json")
        expect(codes).toContain("DEMO_PASSWORD_SECRET_MISSING store/ios/review.json")
        expect(codes).toContain("PASSWORD_IN_REPOSITORY store/ios/review.json")
        expect(codes).toContain("FEATURE_GRAPHIC_SIZE store/android/en-US/images/feature_graphic.png")
        const size = result.issues.find((issue) => issue.code === "SCREENSHOT_SIZE")!
        expect(size.message).toContain("1320x2868")
    })

    it("counts keywords in bytes, as Apple does", async () => {
        validStore()
        // 34 three-byte characters = 102 bytes but only 34 characters.
        put("store/ios/en-US/keywords.txt", "日本語".repeat(11) + "日")
        const result = await checkStoreFolder(repo)
        const issue = result.issues.find((entry) => entry.code === "TEXT_TOO_LONG")
        expect(issue?.message).toContain("bytes")
    })

    it("requires the 6.9-inch iPhone and 13-inch iPad sets and the export compliance answer", async () => {
        validStore()
        rmSync(join(repo, "store/ios/en-US/screenshots/ipad-13"), { recursive: true })
        put("store/ios/app.json", json({ primaryLocale: "en-US", primaryCategory: "PRODUCTIVITY", copyright: "2026 X", ageRating: { a: 1 } }))
        const result = await checkStoreFolder(repo)
        const codes = result.issues.map((issue) => issue.code)
        expect(codes).toContain("SCREENSHOTS_MISSING")
        expect(codes).toContain("EXPORT_COMPLIANCE_MISSING")
        expect(codes).toContain("CONTENT_RIGHTS_MISSING")
    })

    it("reports a missing store/ folder", async () => {
        const result = await checkStoreFolder(repo)
        expect(result.ok).toBe(false)
        expect(result.issues[0]?.code).toBe("STORE_FOLDER_MISSING")
    })

    it("reads PNG and JPEG dimensions from the header", async () => {
        put("a.png", png(10, 20, true))
        put("b.jpg", jpeg(30, 40))
        expect(await readImageInfo(join(repo, "a.png"))).toEqual({ format: "png", width: 10, height: 20, hasAlpha: true })
        expect(await readImageInfo(join(repo, "b.jpg"))).toEqual({ format: "jpeg", width: 30, height: 40, hasAlpha: false })
    })

    it("spaceboy store check --json exits 1 with the full result in error.details; init then check round-trips", async () => {
        const stdout: string[] = []
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdout.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)

        expect(await runCli(["node", "spaceboy", "store", "init", "--dir", repo])).toBe(0)
        const exitCode = await runCli(["node", "spaceboy", "--json", "store", "check", "--dir", repo])
        expect(exitCode).toBe(1)
        const output = JSON.parse(stdout.join(""))
        expect(output.error.code).toBe("STORE_CHECK_FAILED")
        expect(output.error.details.issues.length).toBeGreaterThan(0)
        expect(output.error.details.manualSteps.length).toBeGreaterThan(0)

        rmSync(join(repo, "store"), { recursive: true })
        validStore()
        stdout.length = 0
        expect(await runCli(["node", "spaceboy", "--json", "store", "check", "--dir", repo])).toBe(0)
        expect(JSON.parse(stdout.join("")).ok).toBe(true)
    })
})
