import { Command } from "commander"
import { apiRequestTimeouts, graphqlRequest } from "../client.js"
import { addDeployedEnvironmentOptions, DeployedEnvironmentOptions, resolveDeployedEnvironmentId } from "../deployedEnvironment.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import { EnvironmentInfrastructureData, environmentInfrastructureQuery } from "../operations.js"
import { printJson, printLine } from "../output.js"

const GRAPHQL_SUFFIX = "graphql__request__api"

/**
 * The public URL of a deployed endpoint or page. A function name ("snapshots",
 * or the full export name "snapshots__request__api") is the functions base
 * plus the export; a path starting with "/" is a page on the app's site.
 * Pure, so tests read it without a server.
 */
export function publicUrlFor(target: string, hostingUrl: string | null, graphqlUrl: string | null): { kind: "function" | "page"; url: string } {
    if (target.startsWith("/")) {
        if (hostingUrl === null) {
            throw new CliError("This environment has no site address yet. Deploy first: spaceboy push", EXIT_FAILURE)
        }
        return { kind: "page", url: `${hostingUrl.replace(/\/+$/, "")}${target}` }
    }
    if (graphqlUrl === null || !graphqlUrl.endsWith(GRAPHQL_SUFFIX)) {
        throw new CliError("This environment's functions address is not known yet. Deploy first: spaceboy push", EXIT_FAILURE)
    }
    const exportName = target.includes("__") ? target : `${target}__request__api`
    return { kind: "function", url: `${graphqlUrl.slice(0, -GRAPHQL_SUFFIX.length)}${exportName}` }
}

/** `spaceboy url`: print the exact public URL of a deployed function or page. */
export function registerUrlCommand(program: Command): void {
    addDeployedEnvironmentOptions(
        program
            .command("url")
            .description(
                "Print the exact public URL of a deployed endpoint or page: a function name (snapshots, or snapshots__request__api) or a site path (/snapshots). Use it instead of deriving URLs by hand",
            )
            .argument("<function|page>", "A function name, or a page path that starts with /")
            .option("--env <environment>", "Same as --environment: development, production or an environment id")
            .addHelpText("after", "\nExamples:\n  spaceboy url snapshots --env development\n  spaceboy url /snapshots"),
    ).action(async (target: string, options: DeployedEnvironmentOptions & { env?: string }) => {
        const json = program.opts<{ json?: boolean }>().json === true
        if (target.trim() === "") {
            throw new CliError("Name a function (snapshots) or a page path (/snapshots).", EXIT_USAGE)
        }
        const environmentId = await resolveDeployedEnvironmentId({ ...options, environment: options.env ?? options.environment })
        const data = await graphqlRequest<EnvironmentInfrastructureData>(
            environmentInfrastructureQuery,
            { input: { environmentId } },
            { timeoutMs: apiRequestTimeouts.statusMs },
        )
        const infra = data.environmentInfrastructure
        const { kind, url } = publicUrlFor(target, infra?.hostingUrl ?? null, infra?.graphqlUrl ?? null)
        if (json) {
            printJson({ environmentId, kind, target, url })
            return
        }
        printLine(url)
    })
}
