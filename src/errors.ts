/**
 * Exit codes are part of the CLI contract (documented in the agent guide
 * and docs/billing-refusals.md):
 * 0 success, 1 generic failure, 2 usage error, 3 authentication failure,
 * 4 payment, permission or plan refusal (the --json error carries the
 * refusal's `code`, `amountUsd`, `nextCommand` and `url`), 5 paused by the
 * platform (new deploys and builds temporarily paused for the organisation;
 * retry later), 6 timed out waiting for a payment (nothing was charged or
 * deployed; the link stays valid until the time printed; re-attach with
 * `spaceboy billing wait --project <id>`), 7 a person did not approve an
 * action that destroys production data (declined, or nobody approved it
 * before the link expired; nothing was changed; the --json error code is
 * PERSON_APPROVAL_DENIED or PERSON_APPROVAL_EXPIRED).
 */
export const EXIT_FAILURE = 1
export const EXIT_USAGE = 2
export const EXIT_AUTH = 3
export const EXIT_FORBIDDEN = 4
export const EXIT_PAUSED = 5
export const EXIT_PAYMENT_TIMEOUT = 6
export const EXIT_PERSON_APPROVAL = 7
/**
 * A wait for a deploy ended without its outcome: still running when
 * --timeout passed (DEPLOY_WAIT_TIMEOUT), or its status could not be read
 * (DEPLOY_STATUS_UNKNOWN). The deploy carries on; `error.action` resumes the
 * wait. Distinct from 1, which is a deploy that FAILED.
 */
export const EXIT_WAIT_ENDED = 8

/**
 * A machine-actionable next step attached to an error: a URL the user must
 * open (checkout, dashboard) or a command to run. Surfaced verbatim in the
 * --json error object so agents don't parse prose for remediation.
 */
export interface CliErrorAction {
    kind: "open_url" | "run_command"
    value: string
}

export class CliError extends Error {
    readonly exitCode: number
    /** GraphQL error code (e.g. FAILED_PRECONDITION) when the API supplied one. */
    readonly apiCode?: string
    readonly action?: CliErrorAction
    /**
     * Structured payload a failing command still owes the caller (e.g. the
     * preflight report of a blocked adoption), carried in the --json error
     * object so stdout stays exactly one JSON value.
     */
    readonly details?: unknown

    constructor(
        message: string,
        exitCode: number = EXIT_FAILURE,
        apiCode?: string,
        action?: CliErrorAction,
        details?: unknown,
    ) {
        super(message)
        this.name = "CliError"
        this.exitCode = exitCode
        this.apiCode = apiCode
        this.action = action
        this.details = details
    }
}

/**
 * The API could not answer this time (network failure, HTTP 5xx or 429, a
 * non-JSON gateway page): nothing says the operation itself failed. Polling
 * loops (a deploy wait) retry these; a one-shot command still exits 1.
 */
export class TransientApiError extends CliError {
    /** HTTP status when there was a response; undefined for a network failure. */
    readonly httpStatus?: number
    /** True when the call was abandoned for taking too long (the wait already cost its full timeout). */
    timedOut = false

    constructor(message: string, httpStatus?: number) {
        super(message, EXIT_FAILURE, "API_UNAVAILABLE")
        this.name = "TransientApiError"
        this.httpStatus = httpStatus
    }
}

/** HTTP statuses that say "ask again later", not "this request is wrong". */
export function isTransientHttpStatus(status: number): boolean {
    return status >= 500 || status === 429 || status === 408
}
