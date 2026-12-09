import { CliError } from "./errors.js"

/**
 * Secrets and custom domains come with a published project. The API's
 * refusal says so generically (`--project <id>` placeholder, "service
 * keys"); the commands that hit it rephrase it for what was asked, with
 * the exact publish command as error.action.
 */
const PUBLICATION_REFUSAL = /comes? with a published (?:project|app)/i

export function publishCommand(projectId: string | undefined): string {
    return projectId !== undefined ? `spaceboy billing publish --project ${projectId}` : "spaceboy billing publish --project <projectId>"
}

export async function withPublicationHint<T>(what: string, projectId: string | undefined, run: () => Promise<T>): Promise<T> {
    try {
        return await run()
    } catch (error) {
        if (!(error instanceof CliError) || error.apiCode !== "FAILED_PRECONDITION" || !PUBLICATION_REFUSAL.test(error.message)) {
            throw error
        }
        const command = publishCommand(projectId)
        throw new CliError(
            `${what} need a published project, and this organization has none yet (${error.message.replace(/\s*Publish .*$/, "")}). ` +
                `Publish it: ${command} (prints the price and a checkout link for a person), then run this again.`,
            error.exitCode,
            error.apiCode,
            { kind: "run_command", value: command },
            error.details,
        )
    }
}
