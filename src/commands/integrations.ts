import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { IntegrationsData, integrationsQuery } from "../operations.js"
import { printJson, printLine, printTable } from "../output.js"
import { resolveAccount } from "../resolve.js"
import { registerElevenLabsCommands } from "./elevenlabs.js"
import { registerMobileCredentialCommands } from "./mobileCredentials.js"
import { registerSigninCredentialCommands } from "./signinCredentials.js"
import { registerStripeCommands } from "./stripe.js"

export function registerIntegrationsCommands(program: Command): void {
    const integrations = program
        .command("integrations")
        .description(
            "Connected services and credentials: list them, connect the Stripe key payments apps go live with, Apple (App Store Connect, APNs) and Firebase (FCM) keys for iOS and Android apps, and the OAuth clients behind Google/Apple/GitHub/... sign-in",
        )
    registerElevenLabsCommands(integrations, program)
    registerStripeCommands(integrations, program)
    registerMobileCredentialCommands(integrations, program)
    registerSigninCredentialCommands(integrations, program)

    integrations
        .command("list")
        .description("List integration connections and routing bindings")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const account = await resolveAccount()
            const data = await graphqlRequest<IntegrationsData>(integrationsQuery, {
                input: { accountId: account.id },
                bindingsInput: { accountId: account.id },
            })
            if (json) {
                printJson({
                    connections: data.integrationConnections,
                    bindings: data.integrationBindings,
                })
                return
            }
            printTable(
                ["ID", "PROVIDER", "LABEL", "STATUS", "DETAIL"],
                data.integrationConnections.map((connection) => [
                    connection.id,
                    connection.provider,
                    connection.label,
                    connection.status,
                    connection.detail ?? "-",
                ]),
            )
            if (data.integrationBindings.length > 0) {
                printLine("")
                printTable(
                    ["PROVIDER", "PROJECT", "POSTURE", "CONNECTION"],
                    data.integrationBindings.map((binding) => [
                        binding.provider,
                        binding.projectId ?? "any",
                        binding.posture ?? "any",
                        binding.connectionId,
                    ]),
                )
            }
        })
}
