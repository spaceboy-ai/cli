import { readdir, readFile, stat } from "node:fs/promises"
import { join, relative } from "node:path"

/**
 * `spaceboy store check`: validates a repository's `store/` folder (the
 * App Store and Google Play listing an agent prepares as files) without any
 * network call. Every problem names the file and the rule; the result also
 * lists what Apple and Google only let a person do, and where.
 *
 * Layout (documented in the agent docs page "App Store and Google Play"):
 *
 *   store/app.json                      {"version": "1.2.0"}  shared marketing version
 *   store/ios/app.json                  primaryLocale, categories, copyright,
 *                                       contentRightsDeclaration, usesNonExemptEncryption,
 *                                       ageRating (answers, passed to Apple as-is)
 *   store/ios/review.json               App Review contact, demo account, notes
 *   store/ios/<locale>/name.txt ...     listing text, one file per field
 *   store/ios/<locale>/screenshots/<display>/*.png|jpg
 *   store/android/app.json              defaultLanguage, contactEmail, track, rolloutFraction
 *   store/android/<locale>/title.txt ...
 *   store/android/<locale>/images/phone/*.png|jpg, feature_graphic.png, icon.png
 *
 * Limits live in the tables below so a change on Apple's or Google's side
 * is a one-line edit; the docs page cites where each comes from.
 */

export type Severity = "error" | "warning"

export interface StoreIssue {
    severity: Severity
    platform: "shared" | "ios" | "android"
    /** Path relative to the repository root. */
    path: string
    code: string
    message: string
}

export interface ManualStep {
    platform: "ios" | "android"
    step: string
    where: string
    why: string
}

export interface StoreCheckResult {
    ok: boolean
    root: string
    version: string | null
    platforms: { ios: PlatformSummary; android: PlatformSummary }
    issues: StoreIssue[]
    manualSteps: ManualStep[]
}

export interface PlatformSummary {
    present: boolean
    locales: string[]
    screenshots: number
}

interface TextField {
    file: string
    label: string
    max: number
    min?: number
    required: boolean
    kind?: "url" | "keywords"
}

/** App Store version and app-info localization fields (characters). */
export const iosTextFields: TextField[] = [
    { file: "name.txt", label: "App name", max: 30, min: 2, required: true },
    { file: "subtitle.txt", label: "Subtitle", max: 30, required: false },
    { file: "description.txt", label: "Description", max: 4000, required: true },
    { file: "keywords.txt", label: "Keywords", max: 100, required: true, kind: "keywords" },
    { file: "promotional_text.txt", label: "Promotional text", max: 170, required: false },
    { file: "release_notes.txt", label: "What's New", max: 4000, required: false },
    { file: "support_url.txt", label: "Support URL", max: 255, required: true, kind: "url" },
    { file: "marketing_url.txt", label: "Marketing URL", max: 255, required: false, kind: "url" },
    { file: "privacy_url.txt", label: "Privacy policy URL", max: 255, required: true, kind: "url" },
]

/**
 * Google Play store listing fields (characters). The short description
 * limit is on Google's "Add preview assets" page; title, full description
 * and release notes are the limits Play Console enforces (not restated on
 * that page).
 */
export const androidTextFields: TextField[] = [
    { file: "title.txt", label: "App name", max: 30, required: true },
    { file: "short_description.txt", label: "Short description", max: 80, required: true },
    { file: "full_description.txt", label: "Full description", max: 4000, required: true },
    { file: "release_notes.txt", label: "Release notes", max: 500, required: false },
]

interface Size {
    width: number
    height: number
}

function portraitAndLandscape(sizes: Array<[number, number]>): Size[] {
    return sizes.flatMap(([width, height]) => [
        { width, height },
        { width: height, height: width },
    ])
}

/**
 * App Store screenshot display classes (folder name -> accepted pixel
 * sizes), from Apple's "Screenshot specifications". iphone-6.9 is the one
 * required iPhone set; ipad-13 is required because the starter's app runs
 * on iPad (TARGETED_DEVICE_FAMILY 1,2).
 */
export const iosScreenshotDisplays: Record<string, { sizes: Size[]; required: boolean; label: string }> = {
    "iphone-6.9": {
        label: "iPhone 6.9-inch",
        required: true,
        sizes: portraitAndLandscape([[1260, 2736], [1290, 2796], [1320, 2868]]),
    },
    "iphone-6.5": {
        label: "iPhone 6.5-inch",
        required: false,
        sizes: portraitAndLandscape([[1284, 2778], [1242, 2688]]),
    },
    "iphone-6.1": {
        label: "iPhone 6.1-inch",
        required: false,
        sizes: portraitAndLandscape([[1179, 2556], [1206, 2622]]),
    },
    "ipad-13": {
        label: "iPad 13-inch",
        required: true,
        sizes: portraitAndLandscape([[2064, 2752], [2048, 2732]]),
    },
}

const iosScreenshotsPerSet = { min: 1, max: 10 }
const androidPhoneScreenshots = { min: 2, max: 8, minSide: 320, maxSide: 3840, maxBytes: 8 * 1024 * 1024 }

const contentRightsValues = ["DOES_NOT_USE_THIRD_PARTY_CONTENT", "USES_THIRD_PARTY_CONTENT"]
const androidTracks = ["internal", "alpha", "beta", "production"]
const localePattern = /^[a-z]{2,3}(-[A-Za-z0-9]{2,4}){0,2}$/
const versionPattern = /^\d+(\.\d+){0,2}$/
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const iosManualSteps: ManualStep[] = [
    {
        platform: "ios",
        step: "Create the app record (New App) with the production bundle identifier",
        where: "App Store Connect -> Apps -> + -> New App",
        why: "Apple's API does not create apps: \"create new apps on the App Store Connect website\".",
    },
    {
        platform: "ios",
        step: "Answer App Privacy (the privacy \"nutrition label\") and publish it",
        where: "App Store Connect -> your app -> App Privacy",
        why: "Not available in the App Store Connect API; editable by Account Holder, Admin or App Manager only.",
    },
    {
        platform: "ios",
        step: "Accept the current agreements (and for paid apps or in-app purchases: the Paid Apps Agreement, tax forms and bank account)",
        where: "App Store Connect -> Business (Account Holder only)",
        why: "Agreements are signed by the Account Holder in person; submissions are blocked until they are current.",
    },
    {
        platform: "ios",
        step: "Set price and availability on first release (free in all territories unless changed)",
        where: "App Store Connect -> your app -> Pricing and Availability",
        why: "A person confirms it once.",
    },
]

export const androidManualSteps: ManualStep[] = [
    {
        platform: "android",
        step: "Create the app (name, default language, app or game, free or paid, declarations)",
        where: "Play Console -> Home -> Create app",
        why: "The Google Play Developer API works only with apps that already exist.",
    },
    {
        platform: "android",
        step: "Upload the first app bundle (.aab) by hand and accept Play App Signing",
        where: "Play Console -> Test and release -> Internal testing -> Create new release",
        why: "Google requires the initial upload through Play Console before the API can publish.",
    },
    {
        platform: "android",
        step: "Invite the Spaceboy publishing service account with release permissions for this app",
        where: "Play Console -> Users and permissions -> Invite new users",
        why: "The API acts only with permissions granted in Play Console.",
    },
    {
        platform: "android",
        step: "Complete App content: privacy policy, app access (sign-in instructions), ads, content rating questionnaire, target audience, Data safety",
        where: "Play Console -> Policy and programs -> App content",
        why: "These declarations are Play Console forms; there is no API for them.",
    },
    {
        platform: "android",
        step: "New personal developer accounts: run a closed test with at least 12 testers for 14 days, then apply for production",
        where: "Play Console -> Test and release -> Closed testing, then Dashboard -> Apply for production",
        why: "Google requires it for personal accounts created after 13 November 2023.",
    },
]

class Collector {
    readonly issues: StoreIssue[] = []
    constructor(private readonly repoRoot: string) {}

    add(severity: Severity, platform: StoreIssue["platform"], path: string, code: string, message: string): void {
        this.issues.push({ severity, platform, path: relative(this.repoRoot, path) || ".", code, message })
    }
}

export async function checkStoreFolder(repoRoot: string): Promise<StoreCheckResult> {
    const storeDir = join(repoRoot, "store")
    const collector = new Collector(repoRoot)
    const result: StoreCheckResult = {
        ok: false,
        root: relative(process.cwd(), storeDir) || storeDir,
        version: null,
        platforms: {
            ios: { present: false, locales: [], screenshots: 0 },
            android: { present: false, locales: [], screenshots: 0 },
        },
        issues: collector.issues,
        manualSteps: [],
    }
    if (!(await isDirectory(storeDir))) {
        collector.add("error", "shared", storeDir, "STORE_FOLDER_MISSING", "No store/ folder. Create store/app.json and store/ios/ or store/android/.")
        return result
    }

    const shared = await readJson(collector, "shared", join(storeDir, "app.json"), true)
    if (shared !== undefined) {
        const version = shared["version"]
        if (typeof version !== "string" || !versionPattern.test(version)) {
            collector.add(
                "error",
                "shared",
                join(storeDir, "app.json"),
                "VERSION_INVALID",
                "\"version\" must be one to three dot-separated numbers, e.g. \"1.2.0\" (Apple's CFBundleShortVersionString; Android versionName).",
            )
        } else {
            result.version = version
        }
    }

    const iosDir = join(storeDir, "ios")
    if (await isDirectory(iosDir)) {
        result.platforms.ios = await checkIos(collector, iosDir)
        result.manualSteps.push(...iosManualSteps)
    }
    const androidDir = join(storeDir, "android")
    if (await isDirectory(androidDir)) {
        result.platforms.android = await checkAndroid(collector, androidDir)
        result.manualSteps.push(...androidManualSteps)
    }
    if (!result.platforms.ios.present && !result.platforms.android.present) {
        collector.add("error", "shared", storeDir, "NO_PLATFORM", "store/ has neither ios/ nor android/.")
    }
    result.ok = !collector.issues.some((issue) => issue.severity === "error")
    return result
}

async function checkIos(collector: Collector, iosDir: string): Promise<PlatformSummary> {
    const summary: PlatformSummary = { present: true, locales: [], screenshots: 0 }
    const appPath = join(iosDir, "app.json")
    const app = await readJson(collector, "ios", appPath, true)
    if (app !== undefined) {
        requireString(collector, "ios", appPath, app, "primaryLocale")
        requireString(collector, "ios", appPath, app, "primaryCategory")
        requireString(collector, "ios", appPath, app, "copyright")
        if (!contentRightsValues.includes(String(app["contentRightsDeclaration"]))) {
            collector.add(
                "error",
                "ios",
                appPath,
                "CONTENT_RIGHTS_MISSING",
                `"contentRightsDeclaration" must be one of ${contentRightsValues.join(", ")}: does the app show or access third-party content?`,
            )
        }
        if (typeof app["usesNonExemptEncryption"] !== "boolean") {
            collector.add(
                "error",
                "ios",
                appPath,
                "EXPORT_COMPLIANCE_MISSING",
                "\"usesNonExemptEncryption\" must be true or false. false is right when the app only uses HTTPS and Apple's own encryption; true needs export documentation a person provides in App Store Connect.",
            )
        } else if (app["usesNonExemptEncryption"] === true) {
            collector.add(
                "warning",
                "ios",
                appPath,
                "EXPORT_COMPLIANCE_DOCUMENTS",
                "usesNonExemptEncryption is true: a person must upload export compliance documentation in App Store Connect before review.",
            )
        }
        const ageRating = app["ageRating"]
        if (typeof ageRating !== "object" || ageRating === null || Array.isArray(ageRating) || Object.keys(ageRating).length === 0) {
            collector.add(
                "error",
                "ios",
                appPath,
                "AGE_RATING_MISSING",
                "\"ageRating\" must hold the age rating answers (App Store Connect ageRatingDeclarations attributes, e.g. {\"violenceCartoonOrFantasy\": \"NONE\", ...}); Apple validates the values at submission.",
            )
        }
    }

    const reviewPath = join(iosDir, "review.json")
    const review = await readJson(collector, "ios", reviewPath, true)
    if (review !== undefined) {
        for (const field of ["contactFirstName", "contactLastName", "contactPhone"]) {
            requireString(collector, "ios", reviewPath, review, field)
        }
        const email = review["contactEmail"]
        if (typeof email !== "string" || !emailPattern.test(email)) {
            collector.add("error", "ios", reviewPath, "REVIEW_EMAIL_INVALID", "\"contactEmail\" must be an email address App Review can reach.")
        }
        if (review["demoAccountRequired"] === true) {
            requireString(collector, "ios", reviewPath, review, "demoAccountName")
            const secretName = review["demoAccountPasswordSecret"]
            if (typeof secretName !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(secretName)) {
                collector.add(
                    "error",
                    "ios",
                    reviewPath,
                    "DEMO_PASSWORD_SECRET_MISSING",
                    "With demoAccountRequired, set \"demoAccountPasswordSecret\" to the name of a project secret holding the password (spaceboy secrets set NAME). Passwords never go in the repository.",
                )
            }
        } else if (review["demoAccountRequired"] !== false) {
            collector.add(
                "error",
                "ios",
                reviewPath,
                "DEMO_ACCOUNT_UNDECLARED",
                "\"demoAccountRequired\" must be true or false. If the app needs sign-in to be reviewed, App Review needs a demo account.",
            )
        }
        for (const forbidden of ["demoAccountPassword", "password"]) {
            if (forbidden in review) {
                collector.add(
                    "error",
                    "ios",
                    reviewPath,
                    "PASSWORD_IN_REPOSITORY",
                    `Remove "${forbidden}": keep the password in a project secret and name it in demoAccountPasswordSecret.`,
                )
            }
        }
        if (typeof review["notes"] === "string" && Array.from(review["notes"]).length > 4000) {
            collector.add("error", "ios", reviewPath, "TEXT_TOO_LONG", "\"notes\" is longer than 4000 characters.")
        }
    }

    const locales = await localeDirs(collector, "ios", iosDir)
    summary.locales = locales
    if (locales.length === 0) {
        collector.add("error", "ios", iosDir, "NO_LOCALE", "No locale folder (e.g. store/ios/en-US/) with the listing text.")
    }
    const primaryLocale = typeof app?.["primaryLocale"] === "string" ? app["primaryLocale"] : undefined
    if (primaryLocale !== undefined && locales.length > 0 && !locales.includes(primaryLocale)) {
        collector.add("error", "ios", appPath, "PRIMARY_LOCALE_MISSING", `primaryLocale ${primaryLocale} has no folder store/ios/${primaryLocale}/.`)
    }
    for (const locale of locales) {
        const localeDir = join(iosDir, locale)
        await checkTextFields(collector, "ios", localeDir, iosTextFields)
        summary.screenshots += await checkIosScreenshots(collector, join(localeDir, "screenshots"), locale === primaryLocale || primaryLocale === undefined)
    }
    return summary
}

async function checkIosScreenshots(collector: Collector, dir: string, isPrimary: boolean): Promise<number> {
    if (!(await isDirectory(dir))) {
        if (isPrimary) {
            collector.add("error", "ios", dir, "SCREENSHOTS_MISSING", `No screenshots folder. Add ${Object.keys(iosScreenshotDisplays).filter((key) => iosScreenshotDisplays[key]!.required).map((key) => `screenshots/${key}/`).join(" and ")}.`)
        }
        return 0
    }
    let count = 0
    const present = new Set<string>()
    for (const entry of await readdir(dir)) {
        const displayDir = join(dir, entry)
        if (!(await isDirectory(displayDir))) {
            continue
        }
        const display = iosScreenshotDisplays[entry]
        if (display === undefined) {
            collector.add("error", "ios", displayDir, "UNKNOWN_DISPLAY", `Unknown screenshot folder "${entry}". Use ${Object.keys(iosScreenshotDisplays).join(", ")}.`)
            continue
        }
        present.add(entry)
        const images = await imageFiles(displayDir)
        count += images.length
        if (images.length < iosScreenshotsPerSet.min || images.length > iosScreenshotsPerSet.max) {
            collector.add("error", "ios", displayDir, "SCREENSHOT_COUNT", `${display.label} needs ${String(iosScreenshotsPerSet.min)}-${String(iosScreenshotsPerSet.max)} screenshots; found ${String(images.length)}.`)
        }
        for (const image of images) {
            const info = await readImageInfo(image)
            if (info === undefined) {
                collector.add("error", "ios", image, "IMAGE_UNREADABLE", "Not a readable PNG or JPEG.")
                continue
            }
            if (!display.sizes.some((size) => size.width === info.width && size.height === info.height)) {
                collector.add(
                    "error",
                    "ios",
                    image,
                    "SCREENSHOT_SIZE",
                    `${String(info.width)}x${String(info.height)} is not a ${display.label} size. Accepted: ${display.sizes.map((size) => `${String(size.width)}x${String(size.height)}`).join(", ")}.`,
                )
            }
            if (info.hasAlpha) {
                collector.add("error", "ios", image, "SCREENSHOT_ALPHA", "Screenshots must not have an alpha channel (export without transparency).")
            }
        }
    }
    if (isPrimary) {
        for (const [key, display] of Object.entries(iosScreenshotDisplays)) {
            if (display.required && !present.has(key)) {
                collector.add("error", "ios", join(dir, key), "SCREENSHOTS_MISSING", `${display.label} screenshots are required (folder screenshots/${key}/).`)
            }
        }
    }
    return count
}

async function checkAndroid(collector: Collector, androidDir: string): Promise<PlatformSummary> {
    const summary: PlatformSummary = { present: true, locales: [], screenshots: 0 }
    const appPath = join(androidDir, "app.json")
    const app = await readJson(collector, "android", appPath, true)
    if (app !== undefined) {
        requireString(collector, "android", appPath, app, "defaultLanguage")
        const email = app["contactEmail"]
        if (typeof email !== "string" || !emailPattern.test(email)) {
            collector.add("error", "android", appPath, "CONTACT_EMAIL_INVALID", "\"contactEmail\" (shown on the store listing) must be an email address.")
        }
        const track = app["track"] ?? "internal"
        if (typeof track !== "string" || !androidTracks.includes(track)) {
            collector.add("error", "android", appPath, "TRACK_INVALID", `"track" must be one of ${androidTracks.join(", ")} (default internal).`)
        }
        const fraction = app["rolloutFraction"]
        if (fraction !== undefined && (typeof fraction !== "number" || !(fraction > 0 && fraction <= 1))) {
            collector.add("error", "android", appPath, "ROLLOUT_INVALID", "\"rolloutFraction\" must be a number above 0 and at most 1 (1 = everyone; below 1 = staged rollout).")
        }
        if (fraction !== undefined && fraction !== 1 && track !== "production") {
            collector.add("warning", "android", appPath, "ROLLOUT_IGNORED", "rolloutFraction only applies to the production track.")
        }
    }
    const locales = await localeDirs(collector, "android", androidDir)
    summary.locales = locales
    if (locales.length === 0) {
        collector.add("error", "android", androidDir, "NO_LOCALE", "No locale folder (e.g. store/android/en-US/) with the listing text.")
    }
    const defaultLanguage = typeof app?.["defaultLanguage"] === "string" ? app["defaultLanguage"] : undefined
    if (defaultLanguage !== undefined && locales.length > 0 && !locales.includes(defaultLanguage)) {
        collector.add("error", "android", appPath, "DEFAULT_LANGUAGE_MISSING", `defaultLanguage ${defaultLanguage} has no folder store/android/${defaultLanguage}/.`)
    }
    for (const locale of locales) {
        const localeDir = join(androidDir, locale)
        await checkTextFields(collector, "android", localeDir, androidTextFields)
        summary.screenshots += await checkAndroidImages(collector, join(localeDir, "images"), locale === defaultLanguage || defaultLanguage === undefined)
    }
    return summary
}

async function checkAndroidImages(collector: Collector, dir: string, isDefault: boolean): Promise<number> {
    if (!(await isDirectory(dir))) {
        if (isDefault) {
            collector.add("error", "android", dir, "IMAGES_MISSING", "No images folder: add images/phone/ (2-8 screenshots), images/feature_graphic.png (1024x500) and images/icon.png (512x512).")
        }
        return 0
    }
    const phoneDir = join(dir, "phone")
    const phone = (await isDirectory(phoneDir)) ? await imageFiles(phoneDir) : []
    if (isDefault && (phone.length < androidPhoneScreenshots.min || phone.length > androidPhoneScreenshots.max)) {
        collector.add("error", "android", phoneDir, "SCREENSHOT_COUNT", `Phone screenshots: ${String(androidPhoneScreenshots.min)}-${String(androidPhoneScreenshots.max)} needed; found ${String(phone.length)}.`)
    }
    for (const image of phone) {
        const info = await readImageInfo(image)
        if (info === undefined) {
            collector.add("error", "android", image, "IMAGE_UNREADABLE", "Not a readable PNG or JPEG.")
            continue
        }
        const short = Math.min(info.width, info.height)
        const long = Math.max(info.width, info.height)
        if (short < androidPhoneScreenshots.minSide || long > androidPhoneScreenshots.maxSide) {
            collector.add(
                "error",
                "android",
                image,
                "SCREENSHOT_SIZE",
                `${String(info.width)}x${String(info.height)}: each side must be ${String(androidPhoneScreenshots.minSide)}-${String(androidPhoneScreenshots.maxSide)} px.`,
            )
        } else if (Math.abs(long / short - 16 / 9) > 0.01) {
            collector.add(
                "warning",
                "android",
                image,
                "SCREENSHOT_ASPECT",
                `${String(info.width)}x${String(info.height)} is not 16:9 or 9:16, the phone screenshot shape Google asks for.`,
            )
        }
        if ((await stat(image)).size > androidPhoneScreenshots.maxBytes) {
            collector.add("error", "android", image, "SCREENSHOT_TOO_LARGE", "Phone screenshots must be 8 MB or smaller.")
        }
    }
    await checkFixedImage(collector, join(dir, "feature_graphic.png"), { width: 1024, height: 500 }, "FEATURE_GRAPHIC", isDefault, false)
    await checkFixedImage(collector, join(dir, "icon.png"), { width: 512, height: 512 }, "ICON", isDefault, true)
    return phone.length
}

async function checkFixedImage(
    collector: Collector,
    path: string,
    size: Size,
    code: string,
    required: boolean,
    alphaAllowed: boolean,
): Promise<void> {
    if (!(await isFile(path))) {
        if (required) {
            collector.add("error", "android", path, `${code}_MISSING`, `Required: ${String(size.width)}x${String(size.height)} PNG.`)
        }
        return
    }
    const info = await readImageInfo(path)
    if (info === undefined || info.format !== "png") {
        collector.add("error", "android", path, `${code}_FORMAT`, "Must be a PNG.")
        return
    }
    if (info.width !== size.width || info.height !== size.height) {
        collector.add("error", "android", path, `${code}_SIZE`, `Must be ${String(size.width)}x${String(size.height)}; found ${String(info.width)}x${String(info.height)}.`)
    }
    if (!alphaAllowed && info.hasAlpha) {
        collector.add("error", "android", path, `${code}_ALPHA`, "Must not have an alpha channel (24-bit PNG).")
    }
}

async function checkTextFields(collector: Collector, platform: "ios" | "android", dir: string, fields: TextField[]): Promise<void> {
    for (const field of fields) {
        const path = join(dir, field.file)
        if (!(await isFile(path))) {
            if (field.required) {
                collector.add("error", platform, path, "FIELD_MISSING", `${field.label} is required (${field.file}).`)
            }
            continue
        }
        const text = (await readFile(path, "utf8")).trim()
        if (text.length === 0) {
            if (field.required) {
                collector.add("error", platform, path, "FIELD_EMPTY", `${field.label} is empty.`)
            }
            continue
        }
        // Apple counts keywords in bytes (UTF-8), everything else in characters.
        const unit = field.kind === "keywords" ? "bytes" : "characters"
        const length = field.kind === "keywords" ? Buffer.byteLength(text, "utf8") : Array.from(text).length
        if (length > field.max) {
            collector.add("error", platform, path, "TEXT_TOO_LONG", `${field.label} is ${String(length)} ${unit}; the limit is ${String(field.max)}.`)
        }
        if (field.min !== undefined && length < field.min) {
            collector.add("error", platform, path, "TEXT_TOO_SHORT", `${field.label} needs at least ${String(field.min)} characters.`)
        }
        if (field.kind === "url" && !/^https?:\/\/\S+$/.test(text)) {
            collector.add("error", platform, path, "URL_INVALID", `${field.label} must be a single http(s) URL.`)
        }
        if (field.kind === "keywords" && /,\s|\s,/.test(text)) {
            collector.add("warning", platform, path, "KEYWORD_SPACES", "Spaces around commas count against the keyword limit; separate keywords with commas only.")
        }
        if (field.kind === "keywords") {
            const short = text.split(",").map((keyword) => keyword.trim()).filter((keyword) => Array.from(keyword).length <= 2)
            if (short.length > 0) {
                collector.add("error", platform, path, "KEYWORD_TOO_SHORT", `Each keyword must be longer than 2 characters: ${short.map((keyword) => `"${keyword}"`).join(", ")}.`)
            }
        }
    }
}

async function localeDirs(collector: Collector, platform: "ios" | "android", dir: string): Promise<string[]> {
    const locales: string[] = []
    for (const entry of (await readdir(dir)).sort()) {
        const path = join(dir, entry)
        if (!(await isDirectory(path))) {
            continue
        }
        if (!localePattern.test(entry)) {
            collector.add("error", platform, path, "LOCALE_INVALID", `"${entry}" is not a locale code (e.g. en-US, de-DE, ja).`)
            continue
        }
        locales.push(entry)
    }
    return locales
}

async function readJson(
    collector: Collector,
    platform: StoreIssue["platform"],
    path: string,
    required: boolean,
): Promise<Record<string, unknown> | undefined> {
    if (!(await isFile(path))) {
        if (required) {
            collector.add("error", platform, path, "FILE_MISSING", "Required file is missing.")
        }
        return undefined
    }
    try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as unknown
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            collector.add("error", platform, path, "JSON_NOT_OBJECT", "Must be a JSON object.")
            return undefined
        }
        return parsed as Record<string, unknown>
    } catch (error) {
        collector.add("error", platform, path, "JSON_INVALID", `Not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
    }
}

function requireString(
    collector: Collector,
    platform: StoreIssue["platform"],
    path: string,
    object: Record<string, unknown>,
    key: string,
): void {
    const value = object[key]
    if (typeof value !== "string" || value.trim().length === 0) {
        collector.add("error", platform, path, "FIELD_MISSING", `"${key}" is required.`)
    }
}

async function imageFiles(dir: string): Promise<string[]> {
    return (await readdir(dir))
        .filter((name) => /\.(png|jpe?g)$/i.test(name))
        .sort()
        .map((name) => join(dir, name))
}

export interface ImageInfo {
    format: "png" | "jpeg"
    width: number
    height: number
    hasAlpha: boolean
}

/** Reads dimensions (and PNG alpha) from the header; no image library needed. */
export async function readImageInfo(path: string): Promise<ImageInfo | undefined> {
    const bytes = await readFile(path)
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    if (bytes.length >= 26 && bytes.subarray(0, 8).equals(pngSignature) && bytes.toString("ascii", 12, 16) === "IHDR") {
        const colorType = bytes[25]!
        // Color types 4 (grey+alpha) and 6 (RGBA) carry an alpha channel;
        // a tRNS chunk adds transparency to the others.
        const hasAlpha = colorType === 4 || colorType === 6 || bytes.includes(Buffer.from("tRNS", "ascii"))
        return { format: "png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), hasAlpha }
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
        let offset = 2
        while (offset + 9 < bytes.length) {
            if (bytes[offset] !== 0xff) {
                return undefined
            }
            const marker = bytes[offset + 1]!
            const length = bytes.readUInt16BE(offset + 2)
            const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
            if (isStartOfFrame) {
                return { format: "jpeg", height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7), hasAlpha: false }
            }
            offset += 2 + length
        }
    }
    return undefined
}

async function isDirectory(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isDirectory()
    } catch {
        return false
    }
}

async function isFile(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile()
    } catch {
        return false
    }
}
