import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CliError } from "../src/errors.js"
import { PersonApprovalRefusal, waitForPersonApproval } from "../src/personApproval.js"

const refusal: PersonApprovalRefusal = {
    code: "PERSON_APPROVAL_REQUIRED",
    approvalUrl: "https://spaceboy.test/cli/login?code=BCDF-GHJK",
    approvalToken: "rbd_secret",
    userCode: "BCDF-GHJK",
    expiresAt: new Date(60 * 60_000).toISOString(),
    pollIntervalSeconds: 5,
    action: "ENVIRONMENT_TEARDOWN",
    title: "Delete the production environment shop-prod",
    details: [],
}

describe("waitForPersonApproval", () => {
    beforeEach(() => {
        vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    })
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("gives up after at most 10 minutes even when the link lasts longer, with PERSON_APPROVAL_EXPIRED (exit 7)", async () => {
        let clock = 0
        let polls = 0
        const error = await waitForPersonApproval(refusal, {
            poll: async () => {
                polls += 1
                return "PENDING"
            },
            sleep: async (ms) => {
                clock += ms
            },
            now: () => clock,
            machineReadable: false,
        }).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(CliError)
        expect((error as CliError).exitCode).toBe(7)
        expect((error as CliError).apiCode).toBe("PERSON_APPROVAL_EXPIRED")
        expect(clock).toBeLessThanOrEqual(10 * 60_000 + 5_000)
        expect(polls).toBe(120)
    })

    it("stops at the link's own expiry, and keeps waiting through failed polls", async () => {
        let clock = 0
        let calls = 0
        const error = await waitForPersonApproval(
            { ...refusal, expiresAt: new Date(30_000).toISOString() },
            {
                poll: async () => {
                    calls += 1
                    if (calls === 1) {
                        throw new CliError("network", 1)
                    }
                    return calls === 2 ? "PENDING" : "EXPIRED"
                },
                sleep: async (ms) => {
                    clock += ms
                },
                now: () => clock,
                machineReadable: true,
            },
        ).catch((caught: unknown) => caught)
        expect((error as CliError).apiCode).toBe("PERSON_APPROVAL_EXPIRED")
        expect(calls).toBe(3)
    })
})
