import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_USAGE } from "../errors.js"
import {
    CreateProjectData,
    DeleteProjectData,
    deleteProjectMutation,
    GqlProjectKernelStatus,
    ProjectKernelStatusData,
    ProjectsData,
    connectionInput,
    createProjectMutation,
    projectKernelStatusQuery,
    projectsQuery,
} from "../operations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printSuccess, printTable } from "../output.js"
import { requireProjectId } from "../projectLink.js"
import { developmentDeployWarning, printDevelopmentDeployWarning } from "../pushPreflight.js"
import { applyOrgOption, newIdempotencyKey } from "../resolve.js"
import { registerAdoptCommands } from "./adopt.js"
import { formatContractStanding, formatStarterBaseline } from "./kernel.js"

/** Client-side names for starters; the server keeps its template keys. */
const templateAliases: Record<string, string> = {
    "full-stack": "repobot-auth",
    // The blank client-only starter (no backend), now only on request.
    blank: "repobot-placeholder",
}

/** The starter `projects create` and `start` both use when --template is not given. */
export const DEFAULT_STARTER = "full-stack"

const ORG_HELP = "Organization to act in, by name or id (an alias for SPACEBOY_ACCOUNT, for this command only; default: your default organization)"

/** `full-stack` → `repobot-auth`; anything else passes through as a template key. */
export function resolveTemplateKey(template: string | undefined): string | undefined {
    if (template === undefined || template === "") {
        return undefined
    }
    return templateAliases[template] ?? template
}

export function registerProjectsCommands(program: Command): void {
    const projects = program
        .command("projects")
        .description("Projects in the active organization")

    projects
        .command("list")
        .description("List projects")
        .option("--org <name|id>", ORG_HELP)
        .action(async (options: { org?: string }) => {
            await applyOrgOption(options.org)
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<ProjectsData>(projectsQuery, {
                input: { connection: connectionInput(100) },
            })
            if (json) {
                printJson(data.projects.nodes)
                return
            }
            printTable(
                ["ID", "NAME", "ENVIRONMENTS", "CREATED"],
                data.projects.nodes.map((project) => [
                    project.id,
                    project.name,
                    String(project.environmentCount),
                    formatInstant(project.createdTime),
                ]),
            )
        })

    projects
        .command("show [projectId]")
        .description("One project with kernel-staleness detail (the id as an argument or --project, like other commands; default: the folder's `spaceboy init` link)")
        .option("--project <projectId>", "the project (same as the argument)")
        .action(async (argument: string | undefined, options: { project?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            if (argument !== undefined && options.project !== undefined && argument !== options.project) {
                throw new CliError(`Two different projects were given (${argument} and --project ${options.project}); pass one.`, EXIT_USAGE)
            }
            const projectId = requireProjectId(argument ?? options.project)
            const [projectsData, kernelData] = await Promise.all([
                graphqlRequest<ProjectsData>(projectsQuery, {
                    input: { connection: connectionInput(100) },
                }),
                graphqlRequest<ProjectKernelStatusData>(projectKernelStatusQuery, {
                    input: { projectId },
                }),
            ])
            const project = projectsData.projects.nodes.find((node) => node.id === projectId)
            if (!project) {
                throw new CliError(
                    `Project ${projectId} was not found in the active organization.`,
                )
            }
            const kernel = kernelData.projectKernelStatus
            if (json) {
                printJson({ ...project, kernel })
                return
            }
            printLine(`ID:            ${project.id}`)
            printLine(`Name:          ${project.name}`)
            printLine(`Environments:  ${project.environmentCount}`)
            printLine(`Created:       ${formatInstant(project.createdTime)}`)
            printLine(`Kernel:        ${formatKernelStatus(kernel)}`)
            if (kernel.projectContractVersion != null || kernel.currentContractVersion != null) {
                printLine(`Contract:      ${formatContractStanding(kernel, null)}`)
            }
            const starter = formatStarterBaseline(kernel)
            if (starter !== null) {
                printLine(`Starter:       ${starter}`)
            }
            if (kernel.contractWarning) {
                printDiagnostic(`Warning: ${kernel.contractWarning}`)
            }
        })

    projects
        .command("create")
        .description("Create a project (subject to your plan's project limit)")
        .requiredOption("--name <name>", "Project name")
        .option(
            "--template <key>",
            `Starter: full-stack (sign-in, Postgres, functions), blank (client-only, no backend) or a template key; default: ${DEFAULT_STARTER}, the same as \`spaceboy start\``,
        )
        .option("--org <name|id>", ORG_HELP)
        .action(async (options: { name: string; template?: string; org?: string }) => {
            await applyOrgOption(options.org)
            const json = program.opts<{ json?: boolean }>().json === true
            const templateKey = resolveTemplateKey(options.template ?? DEFAULT_STARTER)
            const data = await graphqlRequest<CreateProjectData>(createProjectMutation, {
                input: {
                    fields: {
                        name: options.name,
                        ...(templateKey ? { templateKey } : {}),
                    },
                    idempotencyKey: newIdempotencyKey(),
                },
            })
            // Before any code is written: would the first development deploy be refused?
            const warning = await developmentDeployWarning(data.createProject.id)
            if (json) {
                printJson(warning === undefined ? data.createProject : { ...data.createProject, developmentDeploy: warning })
                if (warning !== undefined) {
                    printDevelopmentDeployWarning(warning)
                }
                return
            }
            printTable(
                ["ID", "NAME"],
                [[data.createProject.id, data.createProject.name]],
            )
            if (warning !== undefined) {
                printDevelopmentDeployWarning(warning)
            }
        })

    projects
        .command("delete <projectId>")
        .description(
            "Permanently delete a project: its repository, every deployed environment and their data (irreversible)",
        )
        .option("--yes", "Confirm the deletion (required; there is no undo)")
        .action(async (projectId: string, options: { yes?: boolean }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            if (options.yes !== true) {
                throw new CliError(
                    `This permanently deletes project ${projectId}: its repository, every deployed environment, ` +
                        "their databases and users, and its drafts. Re-run with --yes to confirm.",
                    EXIT_USAGE,
                )
            }
            const data = await graphqlRequest<DeleteProjectData>(deleteProjectMutation, {
                input: { id: projectId, idempotencyKey: newIdempotencyKey() },
            })
            if (json) {
                printJson(data.deleteProject)
                return
            }
            printSuccess(
                `Deletion of ${data.deleteProject.name} (${data.deleteProject.id}) started; environments are torn down in the background.`,
            )
        })

    registerAdoptCommands(projects, program)
}

/**
 * The kernel line: the vendored kernel tree is baked at project creation
 * and never refreshed, so this compares the repo's stamped kernel commit
 * against what its template currently publishes. Commit distance is not
 * computable platform-side, so the two identifiers are shown instead.
 */
function formatKernelStatus(kernel: GqlProjectKernelStatus): string {
    const short = (ref: string): string => ref.slice(0, 12)
    if (kernel.vendoredKernelRef === null) {
        return "unknown (repo predates tracking)"
    }
    if (kernel.currentKernelRef === null) {
        return `vendored ${short(kernel.vendoredKernelRef)}; current kernel unknown`
    }
    if (kernel.upToDate === true) {
        return `up to date (${short(kernel.vendoredKernelRef)})`
    }
    return `behind — vendored ${short(kernel.vendoredKernelRef)}, current ${short(kernel.currentKernelRef)}`
}
