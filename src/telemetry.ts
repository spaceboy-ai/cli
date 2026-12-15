import { graphqlRequest } from "./client.js"

/**
 * Anonymous usage counts: the API adds one to a per-day counter and stores
 * nothing else (no IP, user, machine or project). Off with
 * SPACEBOY_TELEMETRY=0 (or false/off/no) or the DO_NOT_TRACK convention.
 */
export function telemetryEnabled(): boolean {
    const flag = (process.env["SPACEBOY_TELEMETRY"] ?? "").trim().toLowerCase()
    if (["0", "false", "off", "no"].includes(flag)) {
        return false
    }
    const doNotTrack = (process.env["DO_NOT_TRACK"] ?? "").trim().toLowerCase()
    return doNotTrack === "" || doNotTrack === "0" || doNotTrack === "false"
}

const recordCliEventMutation = `
    mutation RecordCliEvent($input: RecordCliEventInput!) {
        recordCliEvent(input: $input)
    }
`

/**
 * Counts one `spaceboy start` run. `hasApiKey` false marks a first try on
 * this machine. Never throws and never holds the command up: the request is
 * bounded to 3 seconds and its failure is ignored.
 */
export function recordCliStart(hasApiKey: boolean): Promise<void> {
    if (!telemetryEnabled()) {
        return Promise.resolve()
    }
    return graphqlRequest(
        recordCliEventMutation,
        { input: { event: "START", hasApiKey } },
        { unauthenticated: true, timeoutMs: 3_000 },
    ).then(
        () => undefined,
        () => undefined,
    )
}
