import { describe, expect, it } from "vitest"
import {
    checkStepResponse,
    classifyGraphqlDocument,
    matchJsonPath,
    parseVerifyFile,
} from "../src/appVerify.js"

describe("spaceboy.verify.json", () => {
    it("classifies GraphQL documents with the real parser", () => {
        expect(classifyGraphqlDocument("query { a }")).toBe("query")
        expect(classifyGraphqlDocument("{ currentUser { id } }")).toBe("query")
        expect(
            classifyGraphqlDocument('query { search(text: "# not a comment } mutation { x }") { id } }'),
        ).toBe("query")
        expect(classifyGraphqlDocument("mutation { a }")).toBe("mutation")
        // The regex this replaced let these through.
        expect(classifyGraphqlDocument(",mutation { wipe }")).toBe("mutation")
        expect(classifyGraphqlDocument('query { a(s: "#") } mutation { wipe }')).toBe("multiple")
        expect(classifyGraphqlDocument("subscription { events { id } }")).toBe("subscription")
        expect(classifyGraphqlDocument("query A { a } query B { b }")).toBe("multiple")
        expect(classifyGraphqlDocument("not graphql {")).toBe("invalid")
        expect(classifyGraphqlDocument("fragment F on Query { a }")).toBe("invalid")
    })

    it("matches literals and matchers at dot paths", () => {
        const body = { data: { items: [{ id: "a" }], name: "x@p.dev.spaceboy.test", count: 2 } }
        expect(matchJsonPath(body, "data.items.0.id", "a")).toBeUndefined()
        expect(matchJsonPath(body, "data.items", { minLength: 1 })).toBeUndefined()
        expect(matchJsonPath(body, "data.items", { type: "array" })).toBeUndefined()
        expect(matchJsonPath(body, "data.name", { endsWith: ".spaceboy.test" })).toBeUndefined()
        expect(matchJsonPath(body, "data.missing", { exists: false })).toBeUndefined()
        expect(matchJsonPath(body, "data.count", 3)).toContain("expected 3")
        expect(matchJsonPath(body, "data.items.5.id", { exists: true })).toContain("expected a value")
    })

    it("never prints what the app returned in a failure, only its type and size", () => {
        const secret = "s3cr3t-customer-value"
        const body = { data: { token: secret, list: [secret] } }
        const failures = [
            matchJsonPath(body, "data.token", "other"),
            matchJsonPath(body, "data.token", { equals: "other" }),
            matchJsonPath(body, "data.token", { contains: "zzz" }),
            matchJsonPath(body, "data.token", { endsWith: "zzz" }),
            matchJsonPath(body, "data.token", { type: "number" }),
            matchJsonPath(body, "data.list", { minLength: 5 }),
        ]
        for (const failure of failures) {
            expect(failure).toBeDefined()
            expect(failure).not.toContain(secret)
        }
        expect(failures[0]).toContain("a string of length")
        const [step] = parseVerifyFile({ steps: [{ name: "s", graphql: { query: "{ a }" } }] }, "f").steps
        const lines = checkStepResponse(step!, {
            status: 200,
            text: "",
            json: {
                errors: [{ message: `leaked ${secret}`, path: ["a"], extensions: { code: "INTERNAL" } }],
            },
        })
        expect(lines.join(" ")).not.toContain(secret)
        expect(lines[0]).toContain("INTERNAL at a")
    })

    it("requires no GraphQL errors by default", () => {
        const [step] = parseVerifyFile({ steps: [{ name: "s", graphql: { query: "{ a }" } }] }, "f").steps
        expect(checkStepResponse(step!, { status: 200, text: "", json: { data: { a: 1 } } })).toEqual([])
        expect(
            checkStepResponse(step!, {
                status: 200,
                text: "",
                json: { errors: [{ message: "no", extensions: { code: "PERMISSION_DENIED" } }] },
            })[0],
        ).toContain("PERMISSION_DENIED")
    })
})
