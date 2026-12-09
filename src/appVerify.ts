import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Kind, parse } from "graphql"
import { CliError, EXIT_USAGE } from "./errors.js"

/**
 * `spaceboy.verify.json`: the project's test personas and the smoke steps
 * `spaceboy app verify` runs against its deployed app. Declarative on
 * purpose: an agent adds a step per feature, and the same file runs on
 * development (all steps) and production (only steps that need no sign-in
 * and change nothing).
 */
export const VERIFY_FILE_NAME = "spaceboy.verify.json"

/** The persona a session uses when the caller names none (matches the platform). */
export const DEFAULT_PERSONA = "test-user"

const PERSONA_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const PERSONA_ROLE_PATTERN = /^[a-z][a-z0-9_:.-]{0,63}$/

export interface VerifyPersona {
    displayName?: string
    roles: string[]
}

export type JsonMatcher =
    | { exists: boolean }
    | { equals: unknown }
    | { contains: unknown }
    | { endsWith: string }
    | { type: "string" | "number" | "boolean" | "array" | "object" | "null" }
    | { minLength: number }

export interface VerifyExpect {
    /** Exact HTTP status. HTTP steps default to any 2xx. */
    status?: number
    /** GraphQL: the first error's extensions.code must equal this. */
    errorCode?: string
    /** GraphQL: no errors (the default unless errorCode is set). */
    noErrors?: boolean
    /** The raw response body contains this text. */
    bodyIncludes?: string
    /** Dot paths into the JSON response ("data.items.0.id") with a literal or a matcher. */
    json?: Record<string, unknown>
}

export interface VerifyStep {
    name: string
    /** Sign in as this declared persona first (development only). */
    as?: string
    http?: { base: "site" | "functions"; path: string; method: "GET" | "HEAD" }
    graphql?: { query: string; variables?: Record<string, unknown> }
    expect: VerifyExpect
}

export interface VerifyFile {
    path: string
    personas: Record<string, VerifyPersona>
    steps: VerifyStep[]
}

const MATCHER_KEYS = new Set(["exists", "equals", "contains", "endsWith", "type", "minLength"])

function fail(path: string, message: string): never {
    throw new CliError(`${path}: ${message}`, EXIT_USAGE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Reads and validates the verify file; every problem is a usage error naming the field. */
export function loadVerifyFile(file?: string, options: { required?: boolean } = {}): VerifyFile | undefined {
    const path = resolve(file ?? VERIFY_FILE_NAME)
    if (!existsSync(path)) {
        if (options.required === true || file !== undefined) {
            throw new CliError(
                `No ${VERIFY_FILE_NAME} at ${path}. Declare personas and smoke steps there (see \`spaceboy app verify --help\`).`,
                EXIT_USAGE,
            )
        }
        return undefined
    }
    let raw: unknown
    try {
        raw = JSON.parse(readFileSync(path, "utf8"))
    } catch (error) {
        fail(path, `not valid JSON (${error instanceof Error ? error.message : String(error)})`)
    }
    return parseVerifyFile(raw, path)
}

export function parseVerifyFile(raw: unknown, path: string): VerifyFile {
    if (!isRecord(raw)) {
        fail(path, "must be a JSON object with `personas` and `steps`")
    }
    const personas: Record<string, VerifyPersona> = {}
    const rawPersonas = raw["personas"] ?? {}
    if (!isRecord(rawPersonas)) {
        fail(path, "`personas` must be an object keyed by persona name")
    }
    for (const [name, value] of Object.entries(rawPersonas)) {
        if (!PERSONA_NAME_PATTERN.test(name)) {
            fail(
                path,
                `persona "${name}": names are 1-32 lowercase letters, digits or dashes, starting with a letter`,
            )
        }
        if (!isRecord(value)) {
            fail(path, `persona "${name}" must be an object`)
        }
        const roles = value["roles"] ?? []
        if (
            !Array.isArray(roles) ||
            !roles.every((role) => typeof role === "string" && PERSONA_ROLE_PATTERN.test(role))
        ) {
            fail(path, `persona "${name}": roles must be lowercase names (letters, digits, _:.-)`)
        }
        const displayName = value["displayName"]
        if (displayName !== undefined && (typeof displayName !== "string" || displayName.length > 80)) {
            fail(path, `persona "${name}": displayName must be a string of at most 80 characters`)
        }
        personas[name] = {
            roles: roles as string[],
            displayName: displayName as string | undefined,
        }
    }
    const rawSteps = raw["steps"] ?? []
    if (!Array.isArray(rawSteps)) {
        fail(path, "`steps` must be an array")
    }
    const steps = rawSteps.map((rawStep, index) => parseStep(rawStep, index, personas, path))
    return { path, personas, steps }
}

function parseStep(
    raw: unknown,
    index: number,
    personas: Record<string, VerifyPersona>,
    path: string,
): VerifyStep {
    const where = `step ${index + 1}`
    if (!isRecord(raw)) {
        fail(path, `${where} must be an object`)
    }
    const name = typeof raw["name"] === "string" && raw["name"].trim() !== "" ? raw["name"].trim() : where
    const label = `step "${name}"`
    const as = raw["as"]
    if (as !== undefined) {
        if (typeof as !== "string" || (personas[as] === undefined && as !== DEFAULT_PERSONA)) {
            fail(path, `${label}: "as" must name a persona declared under \`personas\``)
        }
    }
    const hasHttp = raw["http"] !== undefined
    const hasGraphql = raw["graphql"] !== undefined
    if (hasHttp === hasGraphql) {
        fail(path, `${label}: give exactly one of "http" or "graphql"`)
    }
    let http: VerifyStep["http"]
    let graphql: VerifyStep["graphql"]
    if (hasHttp) {
        const value = raw["http"]
        if (
            !isRecord(value) ||
            typeof value["path"] !== "string" ||
            (!value["path"].startsWith("/") && value["base"] !== "functions")
        ) {
            fail(path, `${label}: http needs a "path" (starting with / for the site)`)
        }
        const base = value["base"] ?? "site"
        if (base !== "site" && base !== "functions") {
            fail(
                path,
                `${label}: http "base" is "site" (the web app) or "functions" (the app's API functions)`,
            )
        }
        const method = (value["method"] ?? "GET") as string
        if (method !== "GET" && method !== "HEAD") {
            fail(path, `${label}: http steps only GET or HEAD; change data through a graphql step`)
        }
        if (as !== undefined && base !== "functions") {
            fail(
                path,
                `${label}: a signed-in http step must use base "functions" (the session is never sent to the site)`,
            )
        }
        if (
            /^[a-z][a-z0-9+.-]*:/i.test(value["path"] as string) ||
            (value["path"] as string).startsWith("//")
        ) {
            fail(path, `${label}: http "path" is relative to the deployed app, never a full URL`)
        }
        http = { base, path: value["path"] as string, method }
    } else {
        const value = raw["graphql"]
        if (!isRecord(value) || typeof value["query"] !== "string" || value["query"].trim() === "") {
            fail(path, `${label}: graphql needs a "query" document`)
        }
        const variables = value["variables"]
        if (variables !== undefined && !isRecord(variables)) {
            fail(path, `${label}: graphql "variables" must be an object`)
        }
        graphql = {
            query: value["query"] as string,
            variables: variables as Record<string, unknown> | undefined,
        }
    }
    const rawExpect = raw["expect"] ?? {}
    if (!isRecord(rawExpect)) {
        fail(path, `${label}: "expect" must be an object`)
    }
    const expectation: VerifyExpect = {}
    if (rawExpect["status"] !== undefined) {
        if (!Number.isInteger(rawExpect["status"])) {
            fail(path, `${label}: expect.status must be an HTTP status number`)
        }
        expectation.status = rawExpect["status"] as number
    }
    if (rawExpect["errorCode"] !== undefined) {
        if (typeof rawExpect["errorCode"] !== "string" || hasHttp) {
            fail(path, `${label}: expect.errorCode is a GraphQL error code string (graphql steps only)`)
        }
        expectation.errorCode = rawExpect["errorCode"]
    }
    if (rawExpect["noErrors"] !== undefined) {
        if (typeof rawExpect["noErrors"] !== "boolean") {
            fail(path, `${label}: expect.noErrors must be true or false`)
        }
        expectation.noErrors = rawExpect["noErrors"]
    }
    if (rawExpect["bodyIncludes"] !== undefined) {
        if (typeof rawExpect["bodyIncludes"] !== "string") {
            fail(path, `${label}: expect.bodyIncludes must be a string`)
        }
        expectation.bodyIncludes = rawExpect["bodyIncludes"]
    }
    if (rawExpect["json"] !== undefined) {
        if (!isRecord(rawExpect["json"])) {
            fail(path, `${label}: expect.json maps dot paths to expected values`)
        }
        expectation.json = rawExpect["json"]
    }
    return {
        name,
        as: as as string | undefined,
        http,
        graphql,
        expect: expectation,
    }
}

/**
 * What a GraphQL document would do, from the real GraphQL parser:
 * "query" only when it holds exactly one operation and that operation is a
 * query; anything else ("mutation", "subscription", several operations, or
 * a document that does not parse) never runs against production.
 */
export function classifyGraphqlDocument(
    query: string,
): "query" | "mutation" | "subscription" | "multiple" | "invalid" {
    let document
    try {
        document = parse(query)
    } catch {
        return "invalid"
    }
    const operations = document.definitions.filter(
        (definition) => definition.kind === Kind.OPERATION_DEFINITION,
    )
    if (operations.length !== 1) {
        return operations.length === 0 ? "invalid" : "multiple"
    }
    const operation = operations[0]!
    return operation.kind === Kind.OPERATION_DEFINITION ? operation.operation : "invalid"
}

/** Reads "a.b.0.c" out of a JSON value. */
export function readJsonPath(value: unknown, path: string): { found: boolean; value: unknown } {
    let current: unknown = value
    for (const segment of path.split(".")) {
        if (Array.isArray(current) && /^\d+$/.test(segment)) {
            const index = Number(segment)
            if (index >= current.length) {
                return { found: false, value: undefined }
            }
            current = current[index]
        } else if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
            current = current[segment]
        } else {
            return { found: false, value: undefined }
        }
    }
    return { found: true, value: current }
}

function jsonType(value: unknown): string {
    if (value === null) return "null"
    if (Array.isArray(value)) return "array"
    return typeof value
}

/**
 * What a failure line may say about a value the app returned: its JSON type
 * and size, never its content. Failure lines end up in CI logs, so they must
 * not become a way to read the app's data.
 */
function describeActual(found: boolean, value: unknown): string {
    if (!found) return "nothing"
    if (typeof value === "string") return `a string of length ${value.length}`
    if (Array.isArray(value)) return `an array of length ${value.length}`
    if (value === null) return "null"
    return `a ${jsonType(value)}`
}

/** One failure line per unmet expectation on a JSON path; empty when it matches. */
export function matchJsonPath(body: unknown, path: string, expected: unknown): string | undefined {
    const { found, value } = readJsonPath(body, path)
    const isMatcher =
        isRecord(expected) &&
        Object.keys(expected).length === 1 &&
        MATCHER_KEYS.has(Object.keys(expected)[0]!)
    if (!isMatcher) {
        return found && JSON.stringify(value) === JSON.stringify(expected)
            ? undefined
            : `${path}: expected ${JSON.stringify(expected)}, got ${describeActual(found, value)}`
    }
    const matcher = expected as Record<string, unknown>
    if ("exists" in matcher) {
        const exists = found && value !== null && value !== undefined
        return exists === matcher["exists"]
            ? undefined
            : `${path}: expected ${matcher["exists"] ? "a value" : "no value"}`
    }
    if (!found) {
        return `${path}: missing`
    }
    if ("equals" in matcher) {
        return JSON.stringify(value) === JSON.stringify(matcher["equals"])
            ? undefined
            : `${path}: expected ${JSON.stringify(matcher["equals"])}, got ${describeActual(true, value)}`
    }
    if ("contains" in matcher) {
        const needle = matcher["contains"]
        const ok =
            (typeof value === "string" && typeof needle === "string" && value.includes(needle)) ||
            (Array.isArray(value) && value.some((item) => JSON.stringify(item) === JSON.stringify(needle)))
        return ok
            ? undefined
            : `${path}: expected it to contain ${JSON.stringify(needle)}, got ${describeActual(true, value)}`
    }
    if ("endsWith" in matcher) {
        return typeof value === "string" && value.endsWith(String(matcher["endsWith"]))
            ? undefined
            : `${path}: expected it to end with ${JSON.stringify(matcher["endsWith"])}, got ${describeActual(true, value)}`
    }
    if ("type" in matcher) {
        return jsonType(value) === matcher["type"]
            ? undefined
            : `${path}: expected a ${matcher["type"]}, got ${describeActual(true, value)}`
    }
    const minLength = Number(matcher["minLength"])
    const length = typeof value === "string" || Array.isArray(value) ? value.length : -1
    return length >= minLength
        ? undefined
        : `${path}: expected length >= ${minLength}, got ${describeActual(true, value)}`
}

/** What one HTTP exchange returned, for checking. */
export interface StepResponse {
    status: number
    text: string
    json?: unknown
}

/** Every unmet expectation of a step's response. */
export function checkStepResponse(step: VerifyStep, response: StepResponse): string[] {
    const failures: string[] = []
    const expectation = step.expect
    if (expectation.status !== undefined) {
        if (response.status !== expectation.status) {
            failures.push(`HTTP ${response.status}, expected ${expectation.status}`)
        }
    } else if (step.http !== undefined && (response.status < 200 || response.status >= 300)) {
        failures.push(`HTTP ${response.status}, expected a 2xx`)
    }
    if (step.graphql !== undefined) {
        const body = response.json
        if (!isRecord(body)) {
            failures.push(`not a GraphQL response (HTTP ${response.status})`)
            return failures
        }
        const errors = Array.isArray(body["errors"]) ? (body["errors"] as Array<Record<string, unknown>>) : []
        const firstCode = safeErrorCode(errors[0])
        if (expectation.errorCode !== undefined) {
            if (firstCode !== expectation.errorCode) {
                failures.push(
                    errors.length === 0
                        ? `no error, expected ${expectation.errorCode}`
                        : `error ${firstCode ?? "without a code"}, expected ${expectation.errorCode}`,
                )
            }
        } else if (expectation.noErrors !== false && errors.length > 0) {
            // The code and the field path only: error messages can carry data.
            const path = safeErrorPath(errors[0])
            failures.push(
                `GraphQL error ${firstCode ?? "without a code"}${path ? ` at ${path}` : ""} (${errors.length} error(s)), expected none`,
            )
        }
    }
    if (expectation.bodyIncludes !== undefined && !response.text.includes(expectation.bodyIncludes)) {
        failures.push(`body does not include ${JSON.stringify(expectation.bodyIncludes)}`)
    }
    for (const [path, expected] of Object.entries(expectation.json ?? {})) {
        if (response.json === undefined) {
            failures.push(`${path}: the response is not JSON`)
            continue
        }
        const failure = matchJsonPath(response.json, path, expected)
        if (failure !== undefined) {
            failures.push(failure)
        }
    }
    return failures
}

/** A GraphQL error code when it looks like one (UPPER_SNAKE), else undefined. */
function safeErrorCode(error: Record<string, unknown> | undefined): string | undefined {
    const code = (error?.["extensions"] as Record<string, unknown> | undefined)?.["code"]
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined
}

/** A GraphQL error's field path (names and indexes from the query), truncated. */
function safeErrorPath(error: Record<string, unknown> | undefined): string | undefined {
    const path = error?.["path"]
    if (!Array.isArray(path)) return undefined
    const parts = path.filter(
        (part) =>
            (typeof part === "string" && /^[_A-Za-z][_0-9A-Za-z]{0,63}$/.test(part)) ||
            typeof part === "number",
    )
    return parts.length === 0 ? undefined : parts.slice(0, 8).join(".")
}
