import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { printJson, printLine } from "../output.js"
import { resolveEnvironment } from "../resolve.js"

const createPreviewShareMutation = `
  mutation CliCreatePreviewShare($input: CreateVibeSessionPreviewShareInput!) {
    createVibeSessionPreviewShare(input: $input) { url expiresAt }
  }
`

interface CreatePreviewShareData {
    createVibeSessionPreviewShare: { url: string; expiresAt: string }
}

export function registerPreviewCommands(program: Command): void {
    const preview = program
        .command("preview")
        .description("Shareable links to the live workspace preview")

    preview
        .command("url")
        .description("Mint a shareable preview URL (requires a running session)")
        .option("--env <environmentId>", "Environment id")
        .option("--project <projectId>", "Project id (uses its sandbox by default)")
        .option("--mode <mode>", "sandbox, development, or production", "sandbox")
        .option("--expires <minutes>", "Validity window in minutes", "60")
        .action(
            async (options: {
                env?: string
                project?: string
                mode?: string
                expires: string
            }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const environment = await resolveEnvironment({
                    environmentId: options.env,
                    projectId: options.project,
                    mode: options.mode,
                })
                const data = await graphqlRequest<CreatePreviewShareData>(
                    createPreviewShareMutation,
                    {
                        input: {
                            environmentId: environment.id,
                            expiresMinutes: Number(options.expires),
                        },
                    },
                )
                if (json) {
                    printJson(data.createVibeSessionPreviewShare)
                    return
                }
                printLine(data.createVibeSessionPreviewShare.url)
            },
        )
}
