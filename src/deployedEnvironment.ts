import { Command } from "commander"
import { findLatestDeployForTarget, parseTarget } from "./commands/deploy.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "./errors.js"
import { readProjectLink } from "./projectLink.js"
import { environmentAlias } from "./commands/environments.js"

export interface DeployedEnvironmentOptions {
    project?: string
    target: string
    environment?: string
}

/** The shared way to name a deployed environment: by id, or by project + target. */
export function addDeployedEnvironmentOptions(command: Command): Command {
    return command
        .option("--project <projectId>", "Project id (finds the environment from its latest deploy to --target)")
        .option("--target <target>", "development or production (with --project)", "development")
        .option("--environment <environment>", "Environment id, or development / production with --project (instead of --target)")
}

/**
 * Development environments are per user, so "the project's development
 * environment" is the one its latest development deploy went to, which is
 * the caller's own when the caller deployed it.
 */
export async function resolveDeployedEnvironmentId(options: DeployedEnvironmentOptions): Promise<string> {
    if (options.environment !== undefined) {
        const alias = environmentAlias(options.environment)
        if (alias === undefined) {
            return options.environment
        }
        // An alias names the target: the same lookup --target does.
        return resolveDeployedEnvironmentId({ project: options.project, target: alias.toLowerCase() })
    }
    const projectId = options.project ?? readProjectLink()
    if (projectId === undefined) {
        throw new CliError(
            "Pass --project <projectId> (with --target) or --environment <environmentId>, or run this inside a folder created by `spaceboy init`.",
            EXIT_USAGE,
        )
    }
    const target = parseTarget(options.target)
    const deploy = await findLatestDeployForTarget(projectId, target)
    if (deploy === undefined) {
        throw new CliError(
            `Nothing has been deployed to ${target.toLowerCase()} for this project yet. Deploy first: spaceboy deploy --project ${projectId} --target ${target.toLowerCase()}`,
            EXIT_FAILURE,
        )
    }
    return deploy.environmentId
}
