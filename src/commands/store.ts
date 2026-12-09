import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Command } from "commander"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import { printDiagnostic, printJson, printLine, printSuccess, printTable } from "../output.js"
import { StoreCheckResult, checkStoreFolder } from "../storeCheck.js"

/**
 * `spaceboy store init|check`: the App Store / Google Play listing as files
 * in the repository (`store/`). Validation only, entirely local: nothing is
 * sent to Apple or Google. Submission is planned (see the agent docs page
 * "App Store and Google Play").
 */
export function registerStoreCommands(program: Command): void {
    const store = program
        .command("store")
        .description("App Store and Google Play listings as files in store/: scaffold and validate (local only; a person submits)")

    store
        .command("check")
        .description("Validate store/ (listing text, screenshots, review details) and list what only a person can do in App Store Connect and Play Console")
        .option("--dir <path>", "Repository root that contains store/", ".")
        .action(async (options: { dir: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const result = await checkStoreFolder(resolve(options.dir))
            const errors = result.issues.filter((issue) => issue.severity === "error")
            if (errors.length > 0) {
                // --json: the full result rides in error.details, so stdout
                // stays exactly one JSON value.
                if (!json) {
                    printIssuesAndSteps(result)
                }
                throw new CliError(
                    `store/ has ${String(errors.length)} error(s).`,
                    EXIT_FAILURE,
                    "STORE_CHECK_FAILED",
                    undefined,
                    json ? result : undefined,
                )
            }
            if (json) {
                printJson(result)
                return
            }
            printIssuesAndSteps(result)
            printSuccess(
                `store/ is valid (${[
                    result.platforms.ios.present ? `iOS: ${result.platforms.ios.locales.join(", ")}` : undefined,
                    result.platforms.android.present ? `Android: ${result.platforms.android.locales.join(", ")}` : undefined,
                ]
                    .filter(Boolean)
                    .join("; ")}).`,
            )
        })

    store
        .command("init")
        .description("Write a store/ skeleton to fill in (refuses to overwrite an existing store/)")
        .option("--dir <path>", "Repository root", ".")
        .option("--platform <platform>", "ios, android or both", "both")
        .option("--locale <locale>", "Primary locale", "en-US")
        .action(async (options: { dir: string; platform: string; locale: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const platform = options.platform.toLowerCase()
            if (!["ios", "android", "both"].includes(platform)) {
                throw new CliError("--platform must be ios, android or both.", EXIT_USAGE)
            }
            const root = join(resolve(options.dir), "store")
            if (existsSync(root)) {
                throw new CliError(`${root} already exists; edit it, then run spaceboy store check.`, EXIT_USAGE)
            }
            const files = storeSkeleton(options.locale, platform as "ios" | "android" | "both")
            for (const [path, contents] of Object.entries(files)) {
                const full = join(root, path)
                await mkdir(join(full, ".."), { recursive: true })
                await writeFile(full, contents)
            }
            if (json) {
                printJson({ created: Object.keys(files).map((path) => `store/${path}`) })
                return
            }
            printSuccess(`Wrote ${String(Object.keys(files).length)} files under store/.`)
            printDiagnostic("Fill in the TODO values and add screenshots, then run: spaceboy store check")
        })
}

function printIssuesAndSteps(result: StoreCheckResult): void {
    if (result.issues.length > 0) {
        printTable(
            ["SEVERITY", "PLATFORM", "PATH", "CODE", "MESSAGE"],
            result.issues.map((issue) => [issue.severity, issue.platform, issue.path, issue.code, issue.message]),
        )
    }
    if (result.manualSteps.length > 0) {
        printLine("")
        printLine("Only a person can do these (once per app unless noted):")
        for (const step of result.manualSteps) {
            printLine(`  [${step.platform}] ${step.step}`)
            printLine(`      where: ${step.where}`)
        }
    }
}

function storeSkeleton(locale: string, platform: "ios" | "android" | "both"): Record<string, string> {
    const files: Record<string, string> = {
        "app.json": `${JSON.stringify({ version: "1.0.0" }, null, 2)}\n`,
    }
    if (platform !== "android") {
        files["ios/app.json"] = `${JSON.stringify(
            {
                primaryLocale: locale,
                primaryCategory: "TODO e.g. PRODUCTIVITY",
                copyright: "TODO e.g. 2026 Example Inc.",
                contentRightsDeclaration: "DOES_NOT_USE_THIRD_PARTY_CONTENT",
                usesNonExemptEncryption: false,
                ageRating: {},
            },
            null,
            2,
        )}\n`
        files["ios/review.json"] = `${JSON.stringify(
            {
                contactFirstName: "TODO",
                contactLastName: "TODO",
                contactPhone: "TODO +1 555 0100",
                contactEmail: "TODO",
                demoAccountRequired: true,
                demoAccountName: "TODO review@example.com",
                demoAccountPasswordSecret: "STORE_REVIEW_PASSWORD",
                notes: "",
            },
            null,
            2,
        )}\n`
        for (const field of ["name", "subtitle", "description", "keywords", "promotional_text", "release_notes", "support_url", "privacy_url"]) {
            files[`ios/${locale}/${field}.txt`] = ""
        }
        files[`ios/${locale}/screenshots/iphone-6.9/.keep`] = ""
        files[`ios/${locale}/screenshots/ipad-13/.keep`] = ""
    }
    if (platform !== "ios") {
        files["android/app.json"] = `${JSON.stringify(
            { defaultLanguage: locale, contactEmail: "TODO", track: "internal" },
            null,
            2,
        )}\n`
        for (const field of ["title", "short_description", "full_description", "release_notes"]) {
            files[`android/${locale}/${field}.txt`] = ""
        }
        files[`android/${locale}/images/phone/.keep`] = ""
    }
    return files
}
