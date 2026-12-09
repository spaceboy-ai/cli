import { CliError, EXIT_FAILURE, EXIT_PERSON_APPROVAL } from "./errors.js"
import { printDiagnostic } from "./output.js"

/**
 * A refusal for an action that destroys production data (enforced
 * by the server): a person must approve it at `approvalUrl`. The CLI
 * prints that one link, waits for the decision, and repeats the same request
 * with the token; nothing is run again by hand.
 */
export interface PersonApprovalRefusal {
    code: "PERSON_APPROVAL_REQUIRED"
    approvalUrl: string
    /** Bearer secret for the poll and for repeating the action; never printed. */
    approvalToken: string
    userCode: string
    expiresAt: string
    pollIntervalSeconds: number
    action: string
    title: string
    details: string[]
}

/** The longest the CLI waits for a person, whatever the server allows. */
export const PERSON_APPROVAL_MAX_WAIT_MS = 10 * 60_000

export function personApprovalRefusalOf(error: unknown): PersonApprovalRefusal | undefined {
    if (!(error instanceof CliError)) {
        return undefined
    }
    return (error.details as { personApproval?: PersonApprovalRefusal } | undefined)?.personApproval
}

type PollStatus = "PENDING" | "APPROVED" | "DENIED" | "EXPIRED" | "CLAIMED"

export interface WaitDependencies {
    poll: (approvalToken: string) => Promise<PollStatus>
    sleep: (ms: number) => Promise<void>
    now: () => number
    /** --json, or stderr is not a terminal: also print machine-readable state lines. */
    machineReadable: boolean
}

/**
 * Prints the link once (stderr; with --json or off a terminal also one JSON
 * line per state change, so an agent can hand the link to its person while
 * the command keeps waiting), then polls until a person decides. Returns on
 * approval; otherwise exits 7 with PERSON_APPROVAL_DENIED or
 * PERSON_APPROVAL_EXPIRED, nothing having been changed.
 */
export async function waitForPersonApproval(refusal: PersonApprovalRefusal, deps: WaitDependencies): Promise<void> {
    const state = (value: string, extra: Record<string, unknown> = {}): void => {
        if (deps.machineReadable) {
            printDiagnostic(JSON.stringify({ event: "person_approval", state: value, action: refusal.action, ...extra }))
        }
    }
    printDiagnostic(`A person must approve this: ${refusal.title}.`)
    for (const line of refusal.details) {
        printDiagnostic(`  ${line}`)
    }
    printDiagnostic("")
    printDiagnostic(`  ${refusal.approvalUrl}`)
    printDiagnostic("")
    printDiagnostic(
        `An owner or admin of the organization opens this link, signed in, and approves. ` +
            `Waiting (until ${new Date(Date.parse(refusal.expiresAt)).toLocaleTimeString()}); the command carries on by itself once approved.`,
    )
    state("WAITING_FOR_PERSON", {
        approvalUrl: refusal.approvalUrl,
        userCode: refusal.userCode,
        expiresAt: refusal.expiresAt,
        title: refusal.title,
        details: refusal.details,
    })
    const deadline = Math.min(Date.parse(refusal.expiresAt), deps.now() + PERSON_APPROVAL_MAX_WAIT_MS)
    while (deps.now() < deadline) {
        await deps.sleep(Math.max(1, refusal.pollIntervalSeconds) * 1_000)
        let status: PollStatus
        try {
            status = await deps.poll(refusal.approvalToken)
        } catch (error) {
            if (error instanceof CliError && error.exitCode !== EXIT_FAILURE) {
                throw error
            }
            // A failed poll never ends the wait.
            continue
        }
        if (status === "PENDING") {
            continue
        }
        if (status === "APPROVED") {
            state("APPROVED")
            printDiagnostic("Approved. Carrying on.")
            return
        }
        if (status === "DENIED") {
            state("DENIED")
            throw new CliError(
                `Your person declined this: ${refusal.title}. Nothing was changed.`,
                EXIT_PERSON_APPROVAL,
                "PERSON_APPROVAL_DENIED",
            )
        }
        if (status === "CLAIMED") {
            throw new CliError("This approval was already used. Nothing was changed.", EXIT_PERSON_APPROVAL, "PERSON_APPROVAL_USED")
        }
        break
    }
    state("EXPIRED")
    throw new CliError(
        `Nobody approved this in time: ${refusal.title}. Nothing was changed. ` +
            "The link has expired; run the command again when your person is ready to approve it.",
        EXIT_PERSON_APPROVAL,
        "PERSON_APPROVAL_EXPIRED",
    )
}
