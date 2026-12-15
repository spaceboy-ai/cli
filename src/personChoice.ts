/** One way out of a refusal only the person can choose: it costs money, deletes data, or moves the work elsewhere. */
export interface PersonOption {
    option: "publish" | "free_development_environment" | "other_organization"
    summary: string
    /** What runs once the person has chosen this; it prints any approval or card link the person needs. */
    command: string
    costsMoney: boolean
    deletesData: boolean
}

/**
 * The person's options for a refusal only they can resolve: the free
 * development environment in use (publishing costs money, freeing the
 * other environment deletes its data, another organization moves the
 * project). Undefined for refusals an agent can clear itself.
 */
export function personChoiceFor(code: string | null, refusal: { projectId?: string; blockingProjectId?: string; amountUsd?: number } | undefined, projectId: string): PersonOption[] | undefined {
    if (code !== "FREE_DEVELOPMENT_LIMIT") {
        return undefined
    }
    const price = refusal?.amountUsd !== undefined ? `$${refusal.amountUsd} a month` : "a monthly price"
    const options: PersonOption[] = [
        {
            option: "publish",
            summary: `Publish this project (${price}). Its development environment then does not count against the free one. The command states the price, and the card is charged only after the person approves at the link it prints.`,
            command: `spaceboy billing publish --project ${projectId === "" ? "<project id>" : projectId}`,
            costsMoney: true,
            deletesData: false,
        },
    ]
    if (refusal?.blockingProjectId !== undefined) {
        options.push({
            option: "free_development_environment",
            summary: `Delete the development environment of project ${refusal.blockingProjectId}, which holds the free one now, and all of its data (its code stays in its repository).`,
            command: `spaceboy undeploy --project ${refusal.blockingProjectId} --target development`,
            costsMoney: false,
            deletesData: true,
        })
    }
    options.push({
        option: "other_organization",
        summary: "Build in another organization whose free development environment is unused (`spaceboy orgs list` shows them).",
        command: "spaceboy start --org <organization>",
        costsMoney: false,
        deletesData: false,
    })
    return options
}
