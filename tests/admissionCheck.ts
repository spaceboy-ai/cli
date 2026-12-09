import type { Mock } from "vitest"

/**
 * `push` asks the server whether its deploy would be admitted before it
 * uploads (deployAdmissionCheck). Tests written around the push's other
 * calls stub fetch with this wrapper: the check is answered "admitted"
 * without consuming one of the test's queued answers or appearing in its
 * recorded calls. `admission.refusal` set: that GraphQL error instead.
 */
export const admission: {
    refusal?: { message: string; extensions?: object }
    /** The hosted main head the check reports (null: unknown). */
    mainHeadSha: string | null
    asked: Array<Record<string, unknown>>
} = { asked: [], mainHeadSha: null }

export function fetchAnsweringAdmission(fetchMock: Mock): (url: unknown, init?: { body?: string }) => Promise<unknown> {
    admission.refusal = undefined
    admission.mainHeadSha = null
    admission.asked = []
    return (url, init) => {
        const body = typeof init?.body === "string" ? init.body : ""
        if (body.includes("CliDeployAdmissionCheck")) {
            admission.asked.push((JSON.parse(body) as { variables: { input: Record<string, unknown> } }).variables.input)
            const payload = admission.refusal
                ? { data: null, errors: [admission.refusal] }
                : { data: { deployAdmissionCheck: { admitted: true, mainHeadSha: admission.mainHeadSha } } }
            return Promise.resolve({ status: 200, ok: true, headers: new Headers(), json: async () => payload })
        }
        return fetchMock(url, init) as Promise<unknown>
    }
}
