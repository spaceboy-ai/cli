import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import {
    CreateAppleSigninConnectionData,
    CreateGoogleSigninConnectionData,
    CreateOAuthSigninConnectionData,
    createAppleSigninConnectionMutation,
    createGoogleSigninConnectionMutation,
    createOAuthSigninConnectionMutation,
} from "../mobileOperations.js"
import { newIdempotencyKey } from "../resolve.js"
import { redacted } from "./stripe.js"
import {
    CredentialProvider,
    ProviderSpec,
    addStatusAndDisconnect,
    connect,
    parseTeamId,
    readCredentialFile,
    readP8,
    resolveKeyId,
} from "./mobileCredentials.js"

/**
 * `spaceboy integrations signin <method> connect|status|disconnect`: the
 * OAuth credentials an app's "Continue with Google/Apple/GitHub/..." sign-in
 * runs on. Every production deploy of an app that lists the method in
 * repobot.deploy.json authMethods is refused until they are connected, and
 * the refusal names the command below. Secrets are read from a file or
 * stdin, never from an argument, and never printed.
 */

interface OAuthClientMethod {
    method: string
    provider: CredentialProvider
    displayName: string
    /** Where the client is created; shown in help. */
    console: string
    /**
     * Scopes Spaceboy's shared development client may request (server:
     * DevSigninProviders.ts); set only for the providers that have one.
     */
    developmentScopes?: string
}

// Mirrors the server's OAuthSigninCatalog (plus Google, which has its own
// connect mutation). The server validates the provider either way.
const oauthClientMethods: OAuthClientMethod[] = [
    { method: "google", provider: "GOOGLE_SIGNIN", displayName: "Google", console: "Google Cloud console -> APIs & Services -> Credentials (OAuth client ID, Web application)", developmentScopes: "openid, email, profile" },
    { method: "github", provider: "GITHUB_SIGNIN", displayName: "GitHub", console: "GitHub Developer settings -> OAuth Apps", developmentScopes: "read:user, user:email; with a payment method on file also public_repo, repo, read:org, gist" },
    { method: "facebook", provider: "FACEBOOK_SIGNIN", displayName: "Facebook", console: "Meta for Developers (Facebook Login app)" },
    { method: "discord", provider: "DISCORD_SIGNIN", displayName: "Discord", console: "Discord Developer Portal -> OAuth2" },
    { method: "x", provider: "X_SIGNIN", displayName: "X", console: "X Developer Portal (OAuth 2.0 app)" },
    { method: "linkedin", provider: "LINKEDIN_SIGNIN", displayName: "LinkedIn", console: "LinkedIn Developers (Sign In with LinkedIn)" },
]

const googleClientIdPattern = /\.apps\.googleusercontent\.com$/

export function registerSigninCredentialCommands(integrations: Command, program: Command): void {
    const isJson = (): boolean => program.opts<{ json?: boolean }>().json === true
    const signin = integrations
        .command("signin")
        .description(
            "OAuth sign-in credentials (Google, Apple, GitHub, Facebook, Discord, X, LinkedIn): production deploys of an app that lists the method in repobot.deploy.json authMethods are refused until they are connected. Development environments sign in to GitHub and Google with no setup through Spaceboy's shared development client",
        )

    for (const client of oauthClientMethods) {
        const spec: ProviderSpec = {
            command: `signin ${client.method}`,
            provider: client.provider,
            title: `${client.displayName} sign-in client`,
            description: `The ${client.displayName} OAuth client behind the app's "Continue with ${client.displayName}" button`,
            howToConnect: `spaceboy integrations signin ${client.method} connect --client-id <id> --client-secret-file <file>`,
            ...(client.developmentScopes !== undefined
                ? {
                      developmentFallback:
                          `Development environments: ${client.displayName} sign-in works with no setup through Spaceboy's shared development client ` +
                          `(consent screen "Development sign-in via Spaceboy"; scopes it may request: ${client.developmentScopes}; ` +
                          `ask for more in repobot.deploy.json "authScopes": {"${client.method}": [...]}; at most 5 distinct users per environment, 25 with a payment method). Production needs your own client.`,
                  }
                : {}),
        }
        const command = signin.command(client.method).description(`${spec.description}: connect, status, disconnect`)
        command
            .command("connect")
            .description(`Connect a ${client.displayName} OAuth client (${client.console}); it becomes the organization default`)
            .requiredOption("--client-id <id>", "The OAuth client ID")
            .requiredOption("--client-secret-file <path>", "A file holding only the client secret, or - to read it from stdin")
            .option("--label <label>", "Display label")
            .action(async (options: { clientId: string; clientSecretFile: string; label?: string }) => {
                const clientId = options.clientId.trim()
                if (client.provider === "GOOGLE_SIGNIN" && !googleClientIdPattern.test(clientId)) {
                    throw new CliError("--client-id must be a Google OAuth client ID (it ends in .apps.googleusercontent.com).", EXIT_USAGE)
                }
                const clientSecret = await readCredentialFile(options.clientSecretFile, "--client-secret-file")
                if (clientSecret === "" || /\s/.test(clientSecret)) {
                    throw new CliError("--client-secret-file must hold only the client secret (one value, no spaces).", EXIT_USAGE)
                }
                await connect(spec, isJson(), (accountId) =>
                    (client.provider === "GOOGLE_SIGNIN"
                        ? graphqlRequest<CreateGoogleSigninConnectionData>(createGoogleSigninConnectionMutation, {
                              input: { accountId, clientId, clientSecret, label: options.label ?? null, idempotencyKey: newIdempotencyKey() },
                          }).then((data) => data.createGoogleSigninIntegrationConnection)
                        : graphqlRequest<CreateOAuthSigninConnectionData>(createOAuthSigninConnectionMutation, {
                              input: {
                                  accountId,
                                  provider: client.provider,
                                  clientId,
                                  clientSecret,
                                  label: options.label ?? null,
                                  idempotencyKey: newIdempotencyKey(),
                              },
                          }).then((data) => data.createOAuthSigninIntegrationConnection)
                    ).catch((error: unknown) => {
                        throw redacted(error, clientSecret)
                    }),
                )
            })
        addStatusAndDisconnect(command, spec, isJson)
    }

    const appleSpec: ProviderSpec = {
        command: "signin apple",
        provider: "APPLE_SIGNIN",
        title: "Sign in with Apple key",
        description: 'The Sign in with Apple credentials behind the app\'s "Continue with Apple" button',
        howToConnect:
            "spaceboy integrations signin apple connect --services-id <com.example.app.signin> --team-id <TEAMID> --key-file AuthKey_<KEYID>.p8",
    }
    const apple = signin.command("apple").description(`${appleSpec.description}: connect, status, disconnect`)
    apple
        .command("connect")
        .description(
            "Connect Sign in with Apple (Apple Developer -> Identifiers -> Services ID, and a key with Sign in with Apple enabled); it becomes the organization default",
        )
        .requiredOption("--services-id <id>", "The Services ID (reverse-DNS, e.g. com.example.app.signin)")
        .requiredOption("--team-id <teamId>", "Apple developer Team ID (10 characters, Membership page)")
        .requiredOption("--key-file <path>", "The downloaded AuthKey_<KEYID>.p8 file, or - to read it from stdin")
        .option("--key-id <keyId>", "Key ID (default: taken from the AuthKey_<KEYID>.p8 file name)")
        .option("--label <label>", "Display label")
        .action(async (options: { servicesId: string; teamId: string; keyFile: string; keyId?: string; label?: string }) => {
            const servicesId = options.servicesId.trim()
            const teamId = parseTeamId(options.teamId)
            const keyId = resolveKeyId(options.keyId, options.keyFile)
            const privateKey = await readP8(options.keyFile)
            await connect(appleSpec, isJson(), (accountId) =>
                graphqlRequest<CreateAppleSigninConnectionData>(createAppleSigninConnectionMutation, {
                    input: {
                        accountId,
                        servicesId,
                        appleTeamId: teamId,
                        keyId,
                        privateKey,
                        label: options.label ?? null,
                        idempotencyKey: newIdempotencyKey(),
                    },
                })
                    .then((data) => data.createAppleSigninIntegrationConnection)
                    .catch((error: unknown) => {
                        throw redacted(error, privateKey)
                    }),
            )
        })
    addStatusAndDisconnect(apple, appleSpec, isJson)
}
