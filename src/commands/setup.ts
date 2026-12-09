import { extname } from "node:path"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    AgentRunsData,
    agentRunsQuery,
    CancelProjectSetupData,
    CreateUsageTopUpCheckoutSessionData,
    cancelProjectSetupMutation,
    createUsageTopUpCheckoutSessionMutation,
    GenerateProjectVisionData,
    GqlSetupCheckpoint,
    GqlSetupDraft,
    GqlSetupEvent,
    PrepareSetupPlanData,
    ProjectSetupModelsData,
    ProjectTemplatesData,
    RepoMigrationByIdData,
    RepoMigrationEventsData,
    RetryProjectSetupData,
    SaveSetupStepData,
    SetupDraftByIdData,
    SetupDraftsData,
    SetupEstimateData,
    SetupEventsData,
    AcceptReviewedCheckpointsData,
    StartNextCheckpointData,
    StartProjectSetupData,
    UpsertSetupDraftData,
    UsageSummaryData,
    generateProjectVisionMutation,
    prepareSetupPlanMutation,
    projectSetupModelsQuery,
    projectTemplatesQuery,
    repoMigrationByIdQuery,
    repoMigrationEventsQuery,
    retryProjectSetupMutation,
    saveSetupStepMutation,
    setupDraftByIdQuery,
    setupDraftsQuery,
    setupEstimateQuery,
    setupEventsQuery,
    acceptReviewedCheckpointsMutation,
    startNextCheckpointMutation,
    startProjectSetupMutation,
    upsertSetupDraftMutation,
    usageSummaryQuery,
} from "../operations.js"
import {
    formatInstant,
    printDiagnostic,
    printJson,
    printJsonLine,
    printLine,
    printSuccess,
    printTable,
} from "../output.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"
import { contentTypesByExtension, uploadAttachment } from "./agent.js"

const pollIntervalMs = 5_000
const defaultTimeoutMinutes = 45
/** Migrations transplant whole repos; they run far longer than wizard builds. */
const migrationTimeoutMinutes = 90
/** Migration statuses where the pipeline is done and the user acts next. */
const settledMigrationStatuses = new Set(["AWAITING_REVIEW", "ACCEPTED", "REJECTED", "FAILED"])
/** How long after COMPLETED to wait for the automatic dev publish. */
const publishWaitMs = 10 * 60_000
/**
 * How long to keep polling for a vision result after the mutation's
 * connection died. The pass runs 60–90s of AI calls server-side and keeps
 * going (and bills) after the request drops, so the draft's marker — not
 * the response — is the source of truth for the outcome.
 */
const visionRecoveryBudgetMs = 3 * 60_000
const terminalSetupStatuses = new Set(["COMPLETED", "FAILED"])
const runningSetupStatuses = new Set(["QUEUED", "PROVISIONING", "CONFIGURING", "GENERATING"])
const terminalDeployStatuses = new Set(["SUCCEEDED", "FAILED", "CANCELED"])

export function registerSetupCommands(program: Command): void {
    const setup = program
        .command("setup")
        .description(
            "Build a whole project from a description — the same pipeline as the web wizard (vision, plan, agent build, live dev URL)",
        )

    setup
        .command("start [description]")
        .description(
            "Describe the site in your own words; the agent derives, builds, and publishes it",
        )
        .option(
            "--file <path>",
            "Inspiration image steering the design (repeatable; png, jpeg, webp, gif)",
            (value: string, previous: string[]) => [...previous, value],
            [] as string[],
        )
        .option("--name <name>", "Project name (default: derived from the description)")
        .option("--template <key>", "Starter template key (default: the standard kernel)")
        .option("--logo <path>", "Your logo; committed to the repo and wired into the design")
        .option("--icon <path>", "Your app icon; the favicon set derives from it")
        .option(
            "--design <path[:pageId]>",
            "Exact design comp a page must match, e.g. --design home.png:home (repeatable; bare path targets the landing page; arms design-parity review)",
            (value: string, previous: string[]) => [...previous, value],
            [] as string[],
        )
        .option(
            "--strict-design",
            "Rework each page autonomously until it matches its --design comp (requires --design)",
        )
        .option(
            "--template-only",
            "Use the template as-is: clone it under your name with no agent run (free; requires --template and --name)",
        )
        .option("--model <model>", "Model conducting the setup agent run")
        .option("--yes", "Start without the plan confirmation prompt")
        .option(
            "--review-each",
            "Park at each checkpoint for your review instead of auto-accepting and continuing",
        )
        .option("--no-wait", "Return after the build is queued, without following it")
        .option(
            "--timeout <minutes>",
            "How long --wait follows the build before failing",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (
                description: string | undefined,
                options: {
                    file: string[]
                    name?: string
                    template?: string
                    logo?: string
                    icon?: string
                    design: string[]
                    strictDesign?: boolean
                    templateOnly?: boolean
                    model?: string
                    yes?: boolean
                    reviewEach?: boolean
                    wait: boolean
                    timeout: string
                },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const designTargets = options.design.map(parseDesignOption)
                // Mirrors the Plan UI, which only offers the strict toggle
                // when a binding design target exists to judge against.
                if (options.strictDesign && designTargets.length === 0) {
                    throw new CliError(
                        "--strict-design needs at least one --design comp to rework toward.",
                        EXIT_USAGE,
                    )
                }
                if (options.templateOnly) {
                    // The "use template as-is" fast path needs exactly what a
                    // clone needs: which template, and what to call it.
                    if (!options.template || !options.name) {
                        throw new CliError(
                            "--template-only clones a template as-is: pass --template <key> and --name <name>.",
                            EXIT_USAGE,
                        )
                    }
                    if (designTargets.length > 0) {
                        throw new CliError(
                            "--design needs a described build (its pages come from the vision pass); --template-only clones the template untouched.",
                            EXIT_USAGE,
                        )
                    }
                } else if ((description ?? "").trim().length < 12) {
                    throw new CliError(
                        "Describe the site in at least a sentence — the more detail, the closer the result.",
                        EXIT_USAGE,
                    )
                }

                // Upload files first so a bad path fails before any model call.
                const inspirationAssetIds: string[] = []
                for (const filePath of options.file) {
                    assertUploadedImage(filePath, "Inspiration")
                    const uploaded = await uploadAttachment(filePath)
                    inspirationAssetIds.push(uploaded.assetId)
                    printDiagnostic(`Inspiration: ${filePath}`)
                }
                const brandMark: { logoAssetId?: string; iconAssetId?: string } = {}
                for (const mark of [
                    { path: options.logo, key: "logoAssetId", label: "Logo" } as const,
                    { path: options.icon, key: "iconAssetId", label: "App icon" } as const,
                ]) {
                    if (!mark.path) {
                        continue
                    }
                    assertUploadedImage(mark.path, mark.label)
                    const uploaded = await uploadAttachment(mark.path)
                    brandMark[mark.key] = uploaded.assetId
                    printDiagnostic(`${mark.label}: ${mark.path}`)
                }
                const uploadedDesigns: UploadedDesignTarget[] = []
                for (const design of designTargets) {
                    assertUploadedImage(design.path, "Design target")
                    const uploaded = await uploadAttachment(design.path)
                    uploadedDesigns.push({
                        assetId: uploaded.assetId,
                        filename: uploaded.name,
                        pageId: design.pageId,
                    })
                    printDiagnostic(
                        `Design target: ${design.path}${design.pageId ? ` -> ${design.pageId}` : " -> landing page"}`,
                    )
                }

                const created = await graphqlRequest<UpsertSetupDraftData>(
                    upsertSetupDraftMutation,
                    {
                        input: {
                            fields: {
                                source: "TEMPLATE",
                                ...(options.name ? { name: options.name } : {}),
                                ...(options.template ? { templateKey: options.template } : {}),
                                ...(options.model ? { model: options.model } : {}),
                            },
                            idempotencyKey: newIdempotencyKey(),
                        },
                    },
                )
                let draft = created.upsertProjectSetupDraft
                printDiagnostic(`Setup draft: ${draft.id}`)

                // The brand-mark step mirrors the web wizard's screen. It must
                // land AFTER the vision pass when one runs: vision replaces
                // the draft's steps wholesale, so an earlier save is silently
                // lost. (Template-only clones run no vision, so they save
                // before the start.)
                const saveWizardKnobs = async (): Promise<void> => {
                    if (brandMark.logoAssetId || brandMark.iconAssetId) {
                        // The deterministic phase commits the files and derives
                        // the favicon set / transparent variants from them.
                        const saved = await graphqlRequest<SaveSetupStepData>(
                            saveSetupStepMutation,
                            {
                                input: {
                                    draftId: draft.id,
                                    stepKey: "brandMark",
                                    dataJson: JSON.stringify(brandMark),
                                    completed: true,
                                },
                            },
                        )
                        draft = saved.saveProjectSetupStep
                    }
                }

                if (options.templateOnly) {
                    await saveWizardKnobs()
                    const started = await graphqlRequest<StartProjectSetupData>(
                        startProjectSetupMutation,
                        {
                            input: {
                                draftId: draft.id,
                                idempotencyKey: newIdempotencyKey(),
                                templateOnly: true,
                            },
                        },
                    )
                    draft = started.startProjectSetup
                    if (!options.wait) {
                        if (json) {
                            printJson({ draftId: draft.id, status: draft.status })
                        } else {
                            printDiagnostic(
                                `Template clone queued. Follow it with: spaceboy setup status --draft ${draft.id}`,
                            )
                        }
                        return
                    }
                    await followSetup(draft.id, Number(options.timeout), json, {
                        advance: options.reviewEach !== true,
                    })
                    return
                }

                printDiagnostic("Deriving your site vision (name, pages, theme, copy)...")
                try {
                    const vision = await graphqlRequest<GenerateProjectVisionData>(
                        generateProjectVisionMutation,
                        {
                            input: {
                                draftId: draft.id,
                                // Validated non-empty above for every non-template-only start.
                                description: description ?? "",
                                ...(inspirationAssetIds.length > 0
                                    ? { inspirationAssetIds }
                                    : {}),
                            },
                        },
                    )
                    draft = vision.generateProjectVision
                } catch (error) {
                    // A dead connection is not a dead generation; the draft's
                    // marker carries the outcome of the pass still running
                    // server-side.
                    if (!isVisionRecoverable(error)) {
                        throw error
                    }
                    draft = await recoverVisionOutcome(draft.id, error)
                }

                // An explicit --name wins over the derived one.
                if (options.name && draft.name !== options.name) {
                    const renamed = await graphqlRequest<UpsertSetupDraftData>(
                        upsertSetupDraftMutation,
                        {
                            input: {
                                draftId: draft.id,
                                fields: { name: options.name },
                                idempotencyKey: newIdempotencyKey(),
                            },
                        },
                    )
                    draft = renamed.upsertProjectSetupDraft
                }
                printDiagnostic(`Project: ${draft.name ?? "(unnamed)"}`)

                await saveWizardKnobs()

                // Design targets bind to page ids the vision pass just
                // derived, and the plan compiles its parity asks from the
                // assets step — so this must land after vision and before
                // preparePlan.
                if (uploadedDesigns.length > 0) {
                    draft = await saveDesignTargets(draft, uploadedDesigns)
                }
                if (options.strictDesign) {
                    // Same step the Plan UI's strict toggle saves: parity
                    // judging plus autonomous rework until the pages match.
                    const saved = await graphqlRequest<SaveSetupStepData>(saveSetupStepMutation, {
                        input: {
                            draftId: draft.id,
                            stepKey: "designReview",
                            dataJson: JSON.stringify({ strict: true }),
                            completed: true,
                        },
                    })
                    draft = saved.saveProjectSetupStep
                    printDiagnostic("Strict design review: on")
                }

                await assertCreditsCoverEstimate(draft.id, json)

                printDiagnostic("Preparing the build plan...")
                const prepared = await graphqlRequest<PrepareSetupPlanData>(
                    prepareSetupPlanMutation,
                    { input: { draftId: draft.id } },
                )
                draft = prepared.prepareProjectSetupPlan
                if (!json && draft.planSummary) {
                    printLine("")
                    printLine(draft.planSummary)
                    printLine("")
                }

                if (!options.yes) {
                    const answer = await promptForConfirmation(
                        "Start building? The agent runs on your usage credits. [y/N] ",
                    )
                    if (!/^y(es)?$/i.test(answer.trim())) {
                        printDiagnostic(
                            `Not started. Resume any time with: spaceboy setup retry --draft ${draft.id} (or restart the wizard on the dashboard).`,
                        )
                        return
                    }
                }

                const started = await graphqlRequest<StartProjectSetupData>(
                    startProjectSetupMutation,
                    { input: { draftId: draft.id, idempotencyKey: newIdempotencyKey() } },
                )
                draft = started.startProjectSetup
                if (!options.wait) {
                    if (json) {
                        printJson({ draftId: draft.id, status: draft.status })
                    } else {
                        printDiagnostic(
                            `Build queued. Follow it with: spaceboy setup status --draft ${draft.id}`,
                        )
                    }
                    return
                }

                await followSetup(draft.id, Number(options.timeout), json, {
                    advance: options.reviewEach !== true,
                })
            },
        )

    setup
        .command("migrate <repository>")
        .description(
            "Migrate an existing repository (owner/repo) into a Spaceboy project — the agent transplants the code onto platform standards and parks a PR for your review",
        )
        .option("--ref <ref>", "Branch or ref to migrate from (default: the source default branch)")
        .option("--name <name>", "Project name (default: the repository name)")
        .option("--model <model>", "Model conducting the migration agent run")
        .option("--yes", "Start without the estimate confirmation prompt")
        .option("--no-wait", "Return after the migration is queued, without following it")
        .option(
            "--timeout <minutes>",
            "How long --wait follows the migration before failing",
            String(migrationTimeoutMinutes),
        )
        .action(
            async (
                repository: string,
                options: {
                    ref?: string
                    name?: string
                    model?: string
                    yes?: boolean
                    wait: boolean
                    timeout: string
                },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const [owner, repo, ...extra] = repository.split("/")
                if (!owner || !repo || extra.length > 0) {
                    throw new CliError(
                        "Pass the repository as owner/repo, e.g. spaceboy setup migrate acme/storefront.",
                        EXIT_USAGE,
                    )
                }

                // One upsert carries the whole migrate shape: source columns
                // route startProjectSetup into the migration pipeline.
                const created = await graphqlRequest<UpsertSetupDraftData>(
                    upsertSetupDraftMutation,
                    {
                        input: {
                            fields: {
                                source: "MIGRATE",
                                name: options.name ?? repo,
                                repositoryOwner: owner,
                                repositoryName: repo,
                                ...(options.ref ? { sourceRef: options.ref } : {}),
                                ...(options.model ? { model: options.model } : {}),
                            },
                            idempotencyKey: newIdempotencyKey(),
                        },
                    },
                )
                let draft = created.upsertProjectSetupDraft
                printDiagnostic(`Setup draft: ${draft.id}`)

                await assertCreditsCoverEstimate(draft.id, json)

                if (!options.yes) {
                    const answer = await promptForConfirmation(
                        `Migrate ${owner}/${repo}? The agent runs on your usage credits. [y/N] `,
                    )
                    if (!/^y(es)?$/i.test(answer.trim())) {
                        printDiagnostic("Not started.")
                        return
                    }
                }

                const started = await graphqlRequest<StartProjectSetupData>(
                    startProjectSetupMutation,
                    { input: { draftId: draft.id, idempotencyKey: newIdempotencyKey() } },
                )
                draft = started.startProjectSetup
                if (!draft.migrationId) {
                    throw new CliError(
                        "The migration did not start — check the setup on the dashboard.",
                        EXIT_FAILURE,
                    )
                }
                if (!options.wait) {
                    if (json) {
                        printJson({
                            draftId: draft.id,
                            migrationId: draft.migrationId,
                            projectId: draft.projectId,
                        })
                    } else {
                        printDiagnostic(
                            `Migration queued (${draft.migrationId}). Follow it on the dashboard's migration page.`,
                        )
                    }
                    return
                }
                await followMigration(draft.migrationId, Number(options.timeout), json)
            },
        )

    setup
        .command("status")
        .description("Show a setup's progress (defaults to the most recent one)")
        .option("--draft <draftId>", "Setup draft id")
        .option("--wait", "Follow the roadmap until nothing more is building")
        .option(
            "--advance",
            "With --wait: accept reviewed checkpoints and continue the roadmap (starts billed runs)",
        )
        .option(
            "--timeout <minutes>",
            "How long --wait follows before failing",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (options: {
                draft?: string
                wait?: boolean
                advance?: boolean
                timeout: string
            }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const draftId = options.draft ?? (await resolveLatestDraftId())
                if (options.wait) {
                    await followSetup(draftId, Number(options.timeout), json, {
                        advance: options.advance === true,
                    })
                    return
                }
                const [data, eventsData] = await Promise.all([
                    graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
                        input: { draftId },
                    }),
                    graphqlRequest<SetupEventsData>(setupEventsQuery, { input: { draftId } }),
                ])
                const draft = data.projectSetupDraftById
                const actuals = await fetchSetupActuals(draft, eventsData.projectSetupEvents)
                if (json) {
                    printJson(draftForJsonOutput(draft, actuals))
                    return
                }
                printSetupStatus(draft, eventsData.projectSetupEvents, actuals)
            },
        )

    setup
        .command("events")
        .description(
            "The setup's pipeline events; --follow streams new ones (NDJSON with --json) until the roadmap settles",
        )
        .option("--draft <draftId>", "Setup draft id (default: the most recent setup)")
        .option("--follow", "Keep streaming new events as they happen")
        .option(
            "--timeout <minutes>",
            "How long --follow streams before failing",
            String(defaultTimeoutMinutes),
        )
        .action(async (options: { draft?: string; follow?: boolean; timeout: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const draftId = options.draft ?? (await resolveLatestDraftId())
            if (!options.follow) {
                const data = await graphqlRequest<SetupEventsData>(setupEventsQuery, {
                    input: { draftId },
                })
                if (json) {
                    printJson(data.projectSetupEvents.map(eventForOutput))
                    return
                }
                for (const event of data.projectSetupEvents) {
                    printLine(renderEventLine(event))
                }
                return
            }
            const deadline = Date.now() + Number(options.timeout) * 60_000
            const seenEventIds = new Set<string>()
            for (;;) {
                const [draftData, eventsData] = await Promise.all([
                    graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
                        input: { draftId },
                    }),
                    graphqlRequest<SetupEventsData>(setupEventsQuery, { input: { draftId } }),
                ])
                for (const event of eventsData.projectSetupEvents) {
                    if (seenEventIds.has(event.id)) {
                        continue
                    }
                    seenEventIds.add(event.id)
                    if (json) {
                        printJsonLine(eventForOutput(event))
                    } else {
                        printLine(renderEventLine(event))
                    }
                }
                const draft = draftData.projectSetupDraftById
                if (roadmapSettled(draft)) {
                    if (draft.status === "FAILED") {
                        throw new CliError(
                            draft.failureReason ?? "The setup failed.",
                            EXIT_FAILURE,
                        )
                    }
                    return
                }
                if (Date.now() >= deadline) {
                    throw new CliError(
                        `Still streaming after ${options.timeout} minutes. Re-attach with: ` +
                            `spaceboy setup events --draft ${draftId} --follow`,
                    )
                }
                await sleep(pollIntervalMs)
            }
        })

    setup
        .command("retry")
        .description("Re-run a failed setup; the kept project picks up where it left off")
        .requiredOption("--draft <draftId>", "The failed setup draft id")
        .option(
            "--review-each",
            "Park at each checkpoint for your review instead of auto-accepting and continuing",
        )
        .option("--no-wait", "Return after the retry is queued, without following it")
        .option(
            "--timeout <minutes>",
            "How long --wait follows the build before failing",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (options: {
                draft: string
                reviewEach?: boolean
                wait: boolean
                timeout: string
            }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const data = await graphqlRequest<RetryProjectSetupData>(
                    retryProjectSetupMutation,
                    {
                        input: { draftId: options.draft, idempotencyKey: newIdempotencyKey() },
                    },
                )
                const draft = data.retryProjectSetup
                if (!options.wait) {
                    if (json) {
                        printJson({ draftId: draft.id, status: draft.status })
                    } else {
                        printDiagnostic(
                            `Retry queued. Follow it with: spaceboy setup status --draft ${draft.id}`,
                        )
                    }
                    return
                }
                await followSetup(draft.id, Number(options.timeout), json, {
                    advance: options.reviewEach !== true,
                })
            },
        )

    setup
        .command("cancel")
        .description("Stop a running setup mid-flight; the project is kept and can be retried")
        .requiredOption("--draft <draftId>", "The running setup draft id")
        .action(async (options: { draft: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<CancelProjectSetupData>(
                cancelProjectSetupMutation,
                { input: { draftId: options.draft, idempotencyKey: newIdempotencyKey() } },
            )
            const draft = data.cancelProjectSetup
            if (json) {
                printJson({ draftId: draft.id, status: draft.status })
                return
            }
            printSuccess("Setup canceled. The agent was stopped; the project is kept.")
            printDiagnostic(`Re-run it any time with: spaceboy setup retry --draft ${draft.id}`)
        })

    setup
        .command("checkpoints")
        .description("Show the build roadmap: the setup's ordered checkpoints and where each stands")
        .option("--draft <draftId>", "Setup draft id (default: the most recent setup)")
        .action(async (options: { draft?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const draftId = options.draft ?? (await resolveLatestDraftId())
            const data = await graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
                input: { draftId },
            })
            const draft = data.projectSetupDraftById
            if (json) {
                printJson({ draftId: draft.id, checkpoints: draft.checkpoints })
                return
            }
            if (draft.checkpoints.length === 0) {
                printDiagnostic(
                    "No checkpoint plan yet — it appears once the build plan is prepared.",
                )
                return
            }
            printCheckpointLedger(draft.checkpoints)
            const reviewable = draft.checkpoints.find((c) => c.status === "awaiting_review")
            if (reviewable) {
                printDiagnostic(
                    `"${reviewable.title}" awaits your review. Accept it and continue with: spaceboy setup next`,
                )
            }
        })

    setup
        .command("next")
        .description(
            "Accept the checkpoint under review and start building the next one (billed as a normal agent run)",
        )
        .option("--project <projectId>", "Project id (default: the most recent setup's project)")
        .option("--draft <draftId>", "Resolve the project from this setup draft instead")
        .option("--wait", "Follow the checkpoint's build until it's ready to review")
        .option(
            "--timeout <minutes>",
            "How long --wait follows the checkpoint before failing",
            String(defaultTimeoutMinutes),
        )
        .action(
            async (options: {
                project?: string
                draft?: string
                wait?: boolean
                timeout: string
            }) => {
                const json = program.opts<{ json?: boolean }>().json === true
                let projectId = options.project
                if (!projectId) {
                    const draftId = options.draft ?? (await resolveLatestDraftId())
                    const data = await graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
                        input: { draftId },
                    })
                    projectId = data.projectSetupDraftById.projectId ?? undefined
                    if (!projectId) {
                        throw new CliError(
                            "That setup has no project yet — the checkpoint plan starts once the first build lands.",
                            EXIT_FAILURE,
                        )
                    }
                }
                const data = await graphqlRequest<StartNextCheckpointData>(
                    startNextCheckpointMutation,
                    { input: { projectId, idempotencyKey: newIdempotencyKey() } },
                )
                const draft = data.startNextProjectCheckpoint
                const building = draft.checkpoints.find((c) => c.status === "building")
                if (options.wait && building) {
                    if (!json) {
                        printDiagnostic(`Building the next checkpoint: ${building.title}...`)
                    }
                    await followCheckpoint(draft.id, building.id, Number(options.timeout), json)
                    return
                }
                if (json) {
                    printJson({
                        draftId: draft.id,
                        projectId,
                        building: building ?? null,
                        checkpoints: draft.checkpoints,
                    })
                    return
                }
                printSuccess(
                    building
                        ? `Building the next checkpoint: ${building.title}.`
                        : "Next checkpoint started.",
                )
                printCheckpointLedger(draft.checkpoints)
                printDiagnostic(
                    "Follow it with: spaceboy setup next --wait (or watch it in the workspace)",
                )
            },
        )

    setup
        .command("accept")
        .description(
            'Accept every checkpoint under review — the non-gating "looks good" (builds chain on regardless)',
        )
        .option("--project <projectId>", "Project id (default: the most recent setup's project)")
        .option("--draft <draftId>", "Resolve the project from this setup draft instead")
        .action(async (options: { project?: string; draft?: string }) => {
            const json = program.opts<{ json?: boolean }>().json === true
            let projectId = options.project
            if (!projectId) {
                const draftId = options.draft ?? (await resolveLatestDraftId())
                const data = await graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
                    input: { draftId },
                })
                projectId = data.projectSetupDraftById.projectId ?? undefined
                if (!projectId) {
                    throw new CliError(
                        "That setup has no project yet — the checkpoint plan starts once the first build lands.",
                        EXIT_FAILURE,
                    )
                }
            }
            const data = await graphqlRequest<AcceptReviewedCheckpointsData>(
                acceptReviewedCheckpointsMutation,
                { input: { projectId } },
            )
            const draft = data.acceptReviewedCheckpoints
            if (json) {
                printJson({ draftId: draft.id, projectId, checkpoints: draft.checkpoints })
                return
            }
            const accepted = draft.checkpoints.filter((c) => c.status === "accepted").length
            printSuccess(
                `Reviews accepted (${accepted} of ${draft.checkpoints.length} checkpoints accepted).`,
            )
            printCheckpointLedger(draft.checkpoints)
        })

    setup
        .command("models")
        .description("List the models that can conduct a setup or migration run")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<ProjectSetupModelsData>(projectSetupModelsQuery, {})
            if (json) {
                printJson(data.projectSetupModels)
                return
            }
            printTable(
                ["MODEL", "NAME", "VENDOR", "TAGLINE"],
                data.projectSetupModels.map((option) => [
                    option.recommended ? `${option.model} *` : option.model,
                    option.name,
                    option.vendor,
                    option.tagline,
                ]),
            )
            printDiagnostic("* recommended — pass the MODEL column value to --model.")
        })

    setup
        .command("templates")
        .description("List the starter templates a setup can build from")
        .action(async () => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<ProjectTemplatesData>(projectTemplatesQuery, {})
            if (json) {
                printJson(data.projectTemplates)
                return
            }
            printTable(
                ["KEY", "NAME", "PLATFORM", "CAPABILITIES", "DESCRIPTION"],
                data.projectTemplates.map((template) => [
                    template.key,
                    template.name,
                    template.platform,
                    template.capabilities.join(", ") || "-",
                    truncate(template.description, 60),
                ]),
            )
            printDiagnostic("Pass the KEY column value to --template.")
        })

    const step = setup
        .command("step")
        .description(
            "Read and write the draft's wizard steps directly — every screen of the web wizard is a step (capabilities, marketingPages, styling, authEmails, publishing, ...)",
        )

    step
        .command("set <stepKey>")
        .description(
            "Save one wizard step's JSON payload (the server rejects unknown step keys); e.g. spaceboy setup step set capabilities --data '{\"capabilities\":[\"AUTH\"]}'",
        )
        .requiredOption("--data <json>", "The step's payload as a JSON object")
        .option("--draft <draftId>", "Setup draft id (default: the most recent setup)")
        .option("--no-complete", "Save without marking the step completed")
        .action(
            async (
                stepKey: string,
                options: { data: string; draft?: string; complete: boolean },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                let parsed: unknown
                try {
                    parsed = JSON.parse(options.data)
                } catch {
                    throw new CliError("--data must be valid JSON.", EXIT_USAGE)
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    throw new CliError(
                        "--data must be a JSON object (the step's payload), not an array or scalar.",
                        EXIT_USAGE,
                    )
                }
                const draftId = options.draft ?? (await resolveLatestDraftId())
                const data = await graphqlRequest<SaveSetupStepData>(saveSetupStepMutation, {
                    input: {
                        draftId,
                        stepKey,
                        dataJson: JSON.stringify(parsed),
                        completed: options.complete,
                    },
                })
                const draft = data.saveProjectSetupStep
                if (json) {
                    printJson({ draftId: draft.id, stepKey, stepDataJson: draft.stepDataJson })
                    return
                }
                printSuccess(`Saved the "${stepKey}" step.`)
                printDiagnostic(`Inspect it with: spaceboy setup step show ${stepKey}`)
            },
        )

    step
        .command("show [stepKey]")
        .description("Print a step's stored payload (or every step when no key is given)")
        .option("--draft <draftId>", "Setup draft id (default: the most recent setup)")
        .action(async (stepKey: string | undefined, options: { draft?: string }) => {
            const draftId = options.draft ?? (await resolveLatestDraftId())
            const data = await graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
                input: { draftId },
            })
            const draft = data.projectSetupDraftById
            let stepData: Record<string, unknown> = {}
            try {
                stepData = JSON.parse(draft.stepDataJson) as Record<string, unknown>
            } catch {
                // An unreadable stepData prints as empty below.
            }
            if (stepKey !== undefined && !(stepKey in stepData)) {
                throw new CliError(
                    `No "${stepKey}" step is stored on this draft. Stored steps: ${
                        Object.keys(stepData).join(", ") || "(none)"
                    }.`,
                    EXIT_FAILURE,
                )
            }
            printJson(stepKey !== undefined ? stepData[stepKey] : stepData)
        })
}

interface VisionGenerationMarker {
    state: "RUNNING" | "READY" | "FAILED"
    failureReason?: string
}

/** The visionGeneration progress marker the generation pass stamps into stepData. */
function parseVisionGenerationMarker(stepDataJson: string): VisionGenerationMarker | undefined {
    try {
        const stepData = JSON.parse(stepDataJson) as Record<string, unknown>
        const raw = stepData.visionGeneration as
            | { state?: unknown; failureReason?: unknown }
            | undefined
        const state = raw?.state
        if (state !== "RUNNING" && state !== "READY" && state !== "FAILED") {
            return undefined
        }
        return {
            state,
            failureReason:
                typeof raw?.failureReason === "string" ? raw.failureReason : undefined,
        }
    } catch {
        return undefined
    }
}

/**
 * Recoverable means the pass may still be running server-side: the request
 * died in transit, or the server rejected a raced retry because the first
 * pass is still in flight (VISION_STILL_GENERATING_MESSAGE server-side).
 */
function isVisionRecoverable(error: unknown): boolean {
    if (!(error instanceof CliError)) {
        return false
    }
    if (error.message.startsWith("Could not reach the Spaceboy API")) {
        return true
    }
    return error.apiCode === "FAILED_PRECONDITION" && /still being generated/i.test(error.message)
}

/**
 * Polls the draft's visionGeneration marker until the pass settles. READY
 * hands back the refreshed draft (every step pre-filled, same as a normal
 * response); FAILED or running out the budget surfaces an error.
 */
async function recoverVisionOutcome(draftId: string, original: unknown): Promise<GqlSetupDraft> {
    printDiagnostic(
        "The connection dropped but the generation keeps running server-side; waiting for the result...",
    )
    const deadline = Date.now() + visionRecoveryBudgetMs
    while (Date.now() < deadline) {
        await sleep(pollIntervalMs)
        let draft: GqlSetupDraft
        try {
            const data = await graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
                input: { draftId },
            })
            draft = data.projectSetupDraftById
        } catch {
            // The same flaky network that got us here; keep polling.
            continue
        }
        const marker = parseVisionGenerationMarker(draft.stepDataJson)
        if (marker?.state === "READY") {
            return draft
        }
        if (marker?.state === "FAILED") {
            throw new CliError(
                marker.failureReason ?? "Generating the site vision failed. Try again.",
                EXIT_FAILURE,
            )
        }
    }
    throw original instanceof Error
        ? original
        : new CliError(String(original), EXIT_FAILURE)
}

interface DesignTargetOption {
    path: string
    /** Absent means "the landing page", resolved after the vision pass. */
    pageId?: string
}

interface UploadedDesignTarget {
    assetId: string
    filename: string
    pageId?: string
}

/**
 * Splits `--design comp.png:pricing` into path and page id. Only a trailing
 * token that looks like a page id counts — a bare colon-free path (or one
 * whose suffix has slashes/dots, i.e. is still a path) targets the landing
 * page by default.
 */
function parseDesignOption(raw: string): DesignTargetOption {
    const separator = raw.lastIndexOf(":")
    if (separator > 0) {
        const suffix = raw.slice(separator + 1)
        if (/^[a-z0-9_-]+$/i.test(suffix)) {
            return { path: raw.slice(0, separator), pageId: suffix }
        }
    }
    return { path: raw }
}

/** The slices of the draft's stepDataJson the design-target merge reads. */
interface DesignTargetStepData {
    assets?: { assets?: Array<Record<string, unknown>> }
    marketingPages?: {
        pages?: Array<{ id?: string; path?: string; title?: string; blueprint?: string }>
    }
    dashboard?: { destinations?: Array<{ id?: string; label?: string }> }
}

/**
 * Appends the user's design comps to the draft's assets step as
 * "page-design" targets — the same binding the wizard's design upload
 * creates, which arms the mechanical design-parity judging. Runs after the
 * vision pass (the valid page ids come from it, and vision seeds its own
 * generated comps into this step; user uploads carry no `generated` flag,
 * so they win the binding) and before preparePlan (which compiles the
 * parity asks from this step).
 */
async function saveDesignTargets(
    draft: GqlSetupDraft,
    uploads: UploadedDesignTarget[],
): Promise<GqlSetupDraft> {
    let stepData: DesignTargetStepData = {}
    try {
        stepData = JSON.parse(draft.stepDataJson) as DesignTargetStepData
    } catch {
        // An unreadable stepData still has to fail loudly below: with no
        // known pages, no explicit page id can validate.
    }
    const pages = (stepData.marketingPages?.pages ?? []).filter(
        (page): page is { id: string; path?: string; title?: string; blueprint?: string } =>
            typeof page.id === "string",
    )
    const destinations = (stepData.dashboard?.destinations ?? []).filter(
        (destination): destination is { id: string; label?: string } =>
            typeof destination.id === "string",
    )
    const targetLabels = new Map<string, string>()
    for (const page of pages) {
        targetLabels.set(page.id, page.title ?? page.id)
    }
    targetLabels.set("login", "the sign-in page")
    for (const destination of destinations) {
        targetLabels.set(`dashboard-${destination.id}`, destination.label ?? destination.id)
    }
    const landingPage =
        pages.find((page) => page.path === "/") ??
        pages.find((page) => page.blueprint === "landing") ??
        pages[0]

    const entries = uploads.map((upload) => {
        const targetPageId = upload.pageId ?? landingPage?.id
        if (!targetPageId || !targetLabels.has(targetPageId)) {
            throw new CliError(
                `--design page "${upload.pageId ?? "(landing)"}" is not in the derived plan. ` +
                    `Valid targets: ${[...targetLabels.keys()].join(", ") || "(none yet)"}.`,
                EXIT_USAGE,
            )
        }
        return {
            assetId: upload.assetId,
            filename: upload.filename,
            purpose: `Design target for ${targetLabels.get(targetPageId)}`,
            role: "page-design",
            targetPageId,
        }
    })

    const merged = [...(stepData.assets?.assets ?? []), ...entries]
    const saved = await graphqlRequest<SaveSetupStepData>(saveSetupStepMutation, {
        input: {
            draftId: draft.id,
            stepKey: "assets",
            dataJson: JSON.stringify({ assets: merged }),
            completed: true,
        },
    })
    for (const entry of entries) {
        printDiagnostic(`Design bound: ${entry.filename} -> ${entry.targetPageId}`)
    }
    return saved.saveProjectSetupStep
}

/** Setup uploads are pixels only; documents belong to `agent message`. */
function assertUploadedImage(filePath: string, label: string): void {
    const contentType = contentTypesByExtension[extname(filePath).toLowerCase()]
    if (!contentType || !contentType.startsWith("image/")) {
        throw new CliError(
            `${label} must be an image (png, jpeg, webp, gif): ${filePath}`,
            EXIT_USAGE,
        )
    }
}

/** The roadmap as a table: order, title, status, and any handoff note. */
function printCheckpointLedger(checkpoints: GqlSetupCheckpoint[]): void {
    printTable(
        ["#", "CHECKPOINT", "STATUS", "NOTE"],
        checkpoints.map((checkpoint, index) => [
            String(index + 1),
            checkpoint.title,
            checkpoint.status,
            checkpoint.handoffNote ? truncate(checkpoint.handoffNote, 60) : "-",
        ]),
    )
}

function truncate(text: string, maxLength: number): string {
    const collapsed = text.replace(/\s+/g, " ").trim()
    return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength - 1)}…`
}

/**
 * The upfront credit check the web wizard's estimate step performs; the
 * server enforces the same gate at start, this just fails with a clearer
 * message before any plan work happens.
 */
async function assertCreditsCoverEstimate(draftId: string, json: boolean): Promise<void> {
    const account = await resolveAccount()
    const [estimateData, usageData] = await Promise.all([
        graphqlRequest<SetupEstimateData>(setupEstimateQuery, { input: { draftId } }),
        graphqlRequest<UsageSummaryData>(usageSummaryQuery, {
            input: { accountId: account.id },
        }),
    ])
    const estimate = estimateData.projectSetupEstimate
    const usage = usageData.usageSummary
    const estimatedUsd = estimate.estimatedCostMicros / 1_000_000
    const balanceUsd = usage.creditBalanceUsd + usage.planCreditBalanceUsd
    if (!json) {
        printDiagnostic(
            `Estimate: ~$${estimatedUsd.toFixed(2)} · ~${estimate.estimatedMinutes} min` +
                ` on ${estimate.recommendedModel} (credits available: $${balanceUsd.toFixed(2)})`,
        )
    }
    if (balanceUsd < estimatedUsd) {
        const shortfall = Math.ceil(estimatedUsd - balanceUsd)
        const amountUsd = Math.min(
            usage.maximumTopUpUsd,
            Math.max(usage.minimumTopUpUsd, shortfall),
        )
        const summary =
            `Not enough usage credits: the setup is estimated at ~$${estimatedUsd.toFixed(2)} ` +
            `and the organization has $${balanceUsd.toFixed(2)} available. `
        // A saved card needs no human round-trip: the agent can run the
        // charge command itself and re-run the setup.
        if (usage.hasSavedPaymentMethod) {
            const command = `spaceboy topup ${amountUsd} --charge`
            throw new CliError(
                `${summary}A card is saved — add $${amountUsd} of credits instantly with ` +
                    `\`${command}\`, then re-run this command.`,
                EXIT_FAILURE,
                undefined,
                { kind: "run_command", value: command },
            )
        }
        // Mint a checkout link covering the shortfall so the user (or an
        // agent driving this CLI) has a one-click way to unblock the run.
        // The server-side default return URL lands on the dashboard Usage
        // page, which applies the credit on arrival.
        let topUpUrl: string | undefined
        try {
            const data = await graphqlRequest<CreateUsageTopUpCheckoutSessionData>(
                createUsageTopUpCheckoutSessionMutation,
                { input: { accountId: account.id, amountUsd } },
            )
            topUpUrl = data.createUsageTopUpCheckoutSession.url
        } catch {
            // Checkout unavailable (e.g. Stripe unconfigured); the dashboard
            // pointer below still tells the user where to top up.
        }
        throw new CliError(
            topUpUrl
                ? `${summary}Add $${amountUsd} of credits by completing checkout, then re-run this command ` +
                  `(or run \`spaceboy topup ${amountUsd} --wait\` to watch until the credit lands):\n\n  ${topUpUrl}`
                : `${summary}Top up under Settings -> Usage on the dashboard (minimum $${usage.minimumTopUpUsd}).`,
            EXIT_FAILURE,
            undefined,
            topUpUrl !== undefined ? { kind: "open_url", value: topUpUrl } : undefined,
        )
    }
}

/** The once-each narration state shared by the follow phases. */
interface FollowNarration {
    seenEventIds: Set<string>
    checkpointStatuses: Map<string, string>
}

function narrateEvents(events: GqlSetupEvent[], narration: FollowNarration): void {
    for (const event of events) {
        if (!narration.seenEventIds.has(event.id)) {
            narration.seenEventIds.add(event.id)
            printDiagnostic(`[${event.kind}] ${event.message}`)
        }
    }
}

/**
 * The roadmap's transitions, narrated once each — the same story the web
 * progress page tells with its checkpoint strip.
 */
function narrateCheckpointTransitions(draft: GqlSetupDraft, narration: FollowNarration): void {
    for (const checkpoint of draft.checkpoints) {
        const previous = narration.checkpointStatuses.get(checkpoint.id)
        narration.checkpointStatuses.set(checkpoint.id, checkpoint.status)
        if (previous !== undefined && previous !== checkpoint.status) {
            printDiagnostic(
                `Checkpoint "${checkpoint.title}": ${previous} -> ${checkpoint.status}`,
            )
        }
    }
}

const isBuildingCheckpoint = (checkpoint: GqlSetupCheckpoint): boolean =>
    checkpoint.status === "building"
const isPendingCheckpoint = (checkpoint: GqlSetupCheckpoint): boolean =>
    checkpoint.status === "pending"
const isReviewGate = (checkpoint: GqlSetupCheckpoint): boolean =>
    checkpoint.status === "awaiting_review"

/**
 * True when the pipeline has nothing left it will do on its own: the draft
 * settled and no checkpoint is building — either the roadmap is done or it
 * is parked on a review gate (progress needs an acceptance, not time).
 */
function roadmapSettled(draft: GqlSetupDraft): boolean {
    if (draft.status === "FAILED") {
        return true
    }
    if (draft.status !== "COMPLETED") {
        return false
    }
    const building = draft.checkpoints.some(isBuildingCheckpoint)
    const pending = draft.checkpoints.filter(isPendingCheckpoint).length
    const gated = draft.checkpoints.some(isReviewGate)
    return !building && (pending === 0 || gated)
}

interface RoadmapOutcome {
    draft: GqlSetupDraft
    /** Set when reviews gate progress and auto-advance is off: your move. */
    parkedAt?: GqlSetupCheckpoint
}

/**
 * Follows the checkpoint roadmap after the first checkpoint lands. The
 * server pipelines later builds on its own; when progress gates on an
 * un-reviewed checkpoint, auto-advance accepts it and starts the next
 * build (exactly what `setup next` does) so an unattended `setup start`
 * delivers the whole plan the user confirmed. Without auto-advance the
 * follow parks at the gate instead of starting billed runs.
 */
async function followRoadmap(
    draftId: string,
    initial: GqlSetupDraft,
    deadline: number,
    advance: boolean,
    narration: FollowNarration,
): Promise<RoadmapOutcome> {
    let draft = initial
    // Never re-fire an acceptance for a gate already accepted: the mutation
    // is state-changing, and a stale read must wait for the server to catch
    // up rather than accept (and skip) a later review under the same title.
    const acceptedGateIds = new Set<string>()
    for (;;) {
        const building = draft.checkpoints.some(isBuildingCheckpoint)
        const pending = draft.checkpoints.filter(isPendingCheckpoint).length
        // The server chains checkpoint builds on its own; reviews are
        // non-gating and pile up while later builds run. Two distinct
        // moves, matching the API's split: acceptReviewedCheckpoints is the
        // "looks good" (valid any time, drains every gate at once), while
        // startNextProjectCheckpoint is only the *resume* for a paused or
        // stalled chain — using it to accept final reviews fails with
        // "everything is already built".
        const gates = draft.checkpoints.filter(
            (checkpoint) => isReviewGate(checkpoint) && !acceptedGateIds.has(checkpoint.id),
        )
        if (gates.length > 0 && advance && draft.projectId) {
            const data = await graphqlRequest<AcceptReviewedCheckpointsData>(
                acceptReviewedCheckpointsMutation,
                { input: { projectId: draft.projectId } },
            )
            for (const gate of gates) {
                acceptedGateIds.add(gate.id)
            }
            draft = data.acceptReviewedCheckpoints
            narrateCheckpointTransitions(draft, narration)
            printDiagnostic(
                gates.length === 1
                    ? `Accepted "${gates[0]!.title}"`
                    : `Accepted ${gates.length} reviewed checkpoints`,
            )
            continue
        }
        if (!building) {
            if (pending > 0 && advance && draft.projectId) {
                // Nothing building with work left means the chain stopped
                // seeding (a pause, or a stall the resume retries).
                try {
                    const data = await graphqlRequest<StartNextCheckpointData>(
                        startNextCheckpointMutation,
                        {
                            input: {
                                projectId: draft.projectId,
                                idempotencyKey: newIdempotencyKey(),
                            },
                        },
                    )
                    draft = data.startNextProjectCheckpoint
                    narrateCheckpointTransitions(draft, narration)
                    const started = draft.checkpoints.find(isBuildingCheckpoint)
                    printDiagnostic(
                        `Resumed the checkpoint chain` +
                            (started
                                ? ` — building: ${started.title} (billed as a normal agent run)`
                                : ""),
                    )
                    continue
                } catch (error) {
                    // Our poll can say "idle" while the server has already
                    // seeded the next build; that race is a wait, not a
                    // crash. The timeout bounds persistent refusals.
                    printDiagnostic(
                        `Could not resume the checkpoint chain yet ` +
                            `(${error instanceof Error ? error.message : String(error)}) — retrying.`,
                    )
                }
            } else {
                if (gates.length > 0) {
                    // Auto-advance is off (or the draft has no project
                    // yet): reviews are the user's move.
                    return { draft, parkedAt: gates[0]! }
                }
                if (pending === 0) {
                    return { draft }
                }
            }
        }
        if (Date.now() >= deadline) {
            throw new CliError(
                "The roadmap is still running after the timeout. Keep following it with: " +
                    `spaceboy setup status --draft ${draftId} --wait${advance ? " --advance" : ""}`,
                EXIT_FAILURE,
            )
        }
        await sleep(pollIntervalMs)
        const [draftData, eventsData] = await Promise.all([
            graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, { input: { draftId } }),
            graphqlRequest<SetupEventsData>(setupEventsQuery, { input: { draftId } }),
        ])
        narrateEvents(eventsData.projectSetupEvents, narration)
        draft = draftData.projectSetupDraftById
        narrateCheckpointTransitions(draft, narration)
    }
}

interface SetupActuals {
    costMicros: number
    totalTokens: number
    runCount: number
}

/**
 * What the build has actually cost: every agent run on the setup's project
 * since the newest SETUP_REQUESTED. Checkpoint builds after the first bill
 * as plain chat runs with no setupDraftId, so project + time window is the
 * only attribution available to a client. Best-effort by design — a failed
 * lookup returns undefined and never fails the command.
 */
async function fetchSetupActuals(
    draft: GqlSetupDraft,
    events: GqlSetupEvent[],
): Promise<SetupActuals | undefined> {
    if (!draft.projectId) {
        return undefined
    }
    const startedAfter =
        events.filter((event) => event.kind === "SETUP_REQUESTED").at(-1)?.createdTime ?? null
    try {
        const account = await resolveAccount()
        const data = await graphqlRequest<AgentRunsData>(agentRunsQuery, {
            input: {
                accountId: account.id,
                connection: {
                    pagination: { first: 100 },
                    sort: [{ fieldName: "startedAt", direction: "desc" }],
                },
                filters: {
                    projectId: draft.projectId,
                    kind: null,
                    status: null,
                    startedAfter,
                },
            },
        })
        let costMicros = 0
        let totalTokens = 0
        for (const run of data.agentRuns.nodes) {
            costMicros += run.costMicros ?? 0
            const usage = run.tokenUsage
            totalTokens +=
                (usage?.inputTokens ?? 0) +
                (usage?.outputTokens ?? 0) +
                (usage?.cacheReadTokens ?? 0) +
                (usage?.cacheWriteTokens ?? 0)
        }
        if (costMicros === 0) {
            return undefined
        }
        return { costMicros, totalTokens, runCount: data.agentRuns.nodes.length }
    } catch {
        return undefined
    }
}

function formatActualsLine(actuals: SetupActuals, estimatedCostMicros: number | null): string {
    const cost = `$${(actuals.costMicros / 1_000_000).toFixed(2)}`
    const estimate =
        estimatedCostMicros != null
            ? ` (plan estimate was $${(estimatedCostMicros / 1_000_000).toFixed(2)})`
            : ""
    const tokens =
        actuals.totalTokens >= 1_000_000
            ? `${(actuals.totalTokens / 1_000_000).toFixed(1)}M`
            : `${Math.round(actuals.totalTokens / 1_000)}k`
    const runs = `${actuals.runCount} run${actuals.runCount === 1 ? "" : "s"}`
    return `Agent cost: ${cost} across ${runs}, ${tokens} tokens${estimate}`
}

/** The draft for --json output: embedded JSON strings parsed to real objects. */
function draftForJsonOutput(
    draft: GqlSetupDraft,
    actuals: SetupActuals | undefined,
): Record<string, unknown> {
    const { stepDataJson, ...rest } = draft
    let stepData: unknown = null
    try {
        stepData = JSON.parse(stepDataJson) as unknown
    } catch {
        // An unreadable stepData surfaces as null rather than a string an
        // agent has to guess about.
    }
    return { ...rest, stepData, ...(actuals ? { actualCost: actuals } : {}) }
}

function eventForOutput(event: GqlSetupEvent): Record<string, unknown> {
    let metadata: unknown = null
    if (event.metadata) {
        try {
            metadata = JSON.parse(event.metadata) as unknown
        } catch {
            metadata = event.metadata
        }
    }
    return {
        id: event.id,
        kind: event.kind,
        message: event.message,
        metadata,
        createdTime: event.createdTime,
    }
}

function renderEventLine(event: GqlSetupEvent): string {
    return `${formatInstant(event.createdTime)} [${event.kind}] ${event.message}`
}

/**
 * Polls the setup until it finishes, echoing each pipeline event exactly
 * once. After the first checkpoint lands it keeps following the automatic
 * dev publish and then the rest of the checkpoint roadmap — with
 * options.advance it accepts review gates and continues (the whole plan,
 * unattended); without it, it parks when a review blocks progress. The
 * closing summary tells the roadmap truth and the build's actual cost.
 */
async function followSetup(
    draftId: string,
    timeoutMinutes: number,
    json: boolean,
    options: { advance: boolean },
): Promise<void> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    const narration: FollowNarration = {
        seenEventIds: new Set<string>(),
        checkpointStatuses: new Map<string, string>(),
    }
    let draft: GqlSetupDraft
    let events: GqlSetupEvent[] = []
    for (;;) {
        const [draftData, eventsData] = await Promise.all([
            graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, { input: { draftId } }),
            graphqlRequest<SetupEventsData>(setupEventsQuery, { input: { draftId } }),
        ])
        events = eventsData.projectSetupEvents
        narrateEvents(events, narration)
        draft = draftData.projectSetupDraftById
        narrateCheckpointTransitions(draft, narration)
        if (terminalSetupStatuses.has(draft.status)) {
            break
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `The setup did not finish within ${timeoutMinutes} minutes (status ${draft.status}). ` +
                    `Keep following it with: spaceboy setup status --draft ${draftId} --wait` +
                    (options.advance ? " --advance" : ""),
            )
        }
        await sleep(pollIntervalMs)
    }

    if (draft.status === "FAILED") {
        throw new CliError(
            `${draft.failureReason ?? "The setup failed."} ` +
                `Retry with: spaceboy setup retry --draft ${draftId}`,
            EXIT_FAILURE,
        )
    }

    draft = await waitForLivePublish(draftId, draft)
    const narratedPublishStatus = draft.liveDeploy?.status
    // COMPLETED on a multi-checkpoint plan means "first checkpoint ready",
    // not "project built" — keep following the roadmap the server is still
    // delivering (and, with advance, accept the gates along the way).
    let parkedAt: GqlSetupCheckpoint | undefined
    if (draft.checkpoints.length > 0) {
        const outcome = await followRoadmap(
            draftId,
            draft,
            deadline,
            options.advance,
            narration,
        )
        draft = outcome.draft
        parkedAt = outcome.parkedAt
        // The last checkpoint merge triggers its own dev publish.
        draft = await waitForLivePublish(draftId, draft, narratedPublishStatus)
    }
    // Re-read events for the closing message: the decline (or the deploy
    // hand-off) is recorded alongside the COMPLETED flip and may postdate
    // the loop's last snapshot.
    events = (
        await graphqlRequest<SetupEventsData>(setupEventsQuery, { input: { draftId } })
    ).projectSetupEvents
    narrateEvents(events, narration)
    const decline = publishDeclineCode(events)
    const duration = formatSetupDuration(draft, events)
    const remainingCheckpoints = draft.checkpoints.filter(isPendingCheckpoint).length
    const actuals = await fetchSetupActuals(draft, events)
    if (json) {
        printJson({
            draftId: draft.id,
            projectId: draft.projectId,
            status: draft.status,
            duration,
            liveUrl: draft.liveDeploy?.resultUrl ?? null,
            publishDeclineCode: decline ?? null,
            checkpoints: draft.checkpoints.map((checkpoint) => ({
                id: checkpoint.id,
                title: checkpoint.title,
                status: checkpoint.status,
            })),
            parkedForReview: parkedAt?.id ?? null,
            remainingCheckpoints,
            actualCost: actuals ?? null,
        })
        return
    }
    if (parkedAt) {
        printSuccess(
            `"${parkedAt.title}" of "${draft.name}" is ready for review` +
                (duration ? ` (${duration})` : "") +
                ` — ${remainingCheckpoints} more planned.`,
        )
    } else {
        printSuccess(
            `"${draft.name}" is built` +
                (duration ? ` (${duration})` : "") +
                (draft.checkpoints.length > 1
                    ? ` — all ${draft.checkpoints.length} checkpoints.`
                    : "."),
        )
    }
    if (actuals) {
        printDiagnostic(formatActualsLine(actuals, draft.estimatedCostMicros))
    }
    if (draft.liveDeploy?.resultUrl) {
        printLine(`Live at: ${draft.liveDeploy.resultUrl}`)
    } else if (draft.liveDeploy && !terminalDeployStatuses.has(draft.liveDeploy.status)) {
        printDiagnostic(
            "The dev publish is still running; check it with: spaceboy deploys --project " +
                `${draft.projectId}`,
        )
    } else if (decline === "AUTO_PUBLISH_OFF") {
        printDiagnostic(
            "Auto-publish is off for this project. Publish whenever you're ready with: " +
                `spaceboy deploy --project ${draft.projectId} --target development`,
        )
    } else {
        printDiagnostic(
            `Publish it with: spaceboy deploy --project ${draft.projectId} --target development`,
        )
    }
    printDiagnostic(
        parkedAt
            ? "Review it from your sandbox, then continue with: spaceboy setup next"
            : "Keep building from the dashboard workspace, or: spaceboy agent message <text>",
    )
}

/**
 * Follows one checkpoint's build (started by `setup next`) until it leaves
 * `building` — the draft itself is already COMPLETED at this point, so
 * `status --wait` would return immediately; the checkpoint ledger is the
 * only truth about this run. Echoes new pipeline events and checkpoint
 * transitions with the same narration as followSetup.
 */
async function followCheckpoint(
    draftId: string,
    checkpointId: string,
    timeoutMinutes: number,
    json: boolean,
): Promise<void> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    const seenEventIds = new Set<string>()
    const checkpointStatuses = new Map<string, string>()
    for (;;) {
        const [draftData, eventsData] = await Promise.all([
            graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, { input: { draftId } }),
            graphqlRequest<SetupEventsData>(setupEventsQuery, { input: { draftId } }),
        ])
        for (const event of eventsData.projectSetupEvents) {
            if (!seenEventIds.has(event.id)) {
                seenEventIds.add(event.id)
                printDiagnostic(`[${event.kind}] ${event.message}`)
            }
        }
        const draft = draftData.projectSetupDraftById
        for (const checkpoint of draft.checkpoints) {
            const previous = checkpointStatuses.get(checkpoint.id)
            checkpointStatuses.set(checkpoint.id, checkpoint.status)
            if (previous !== undefined && previous !== checkpoint.status) {
                printDiagnostic(
                    `Checkpoint "${checkpoint.title}": ${previous} -> ${checkpoint.status}`,
                )
            }
        }
        const target = draft.checkpoints.find((checkpoint) => checkpoint.id === checkpointId)
        if (!target) {
            throw new CliError(
                "That checkpoint disappeared from the plan — check: spaceboy setup checkpoints",
                EXIT_FAILURE,
            )
        }
        if (target.status !== "building") {
            const remaining = draft.checkpoints.filter(
                (checkpoint) => checkpoint.status === "pending",
            ).length
            if (json) {
                printJson({
                    draftId: draft.id,
                    checkpoint: target,
                    remainingCheckpoints: remaining,
                })
                return
            }
            printSuccess(`"${target.title}" is ready to review.`)
            if (target.handoffNote) {
                printLine(`Agent: ${truncate(target.handoffNote, 300)}`)
            }
            printDiagnostic(
                remaining > 0
                    ? `Review it from your sandbox, then continue with: spaceboy setup next (${remaining} more planned)`
                    : "That was the last planned checkpoint — review it from your sandbox.",
            )
            return
        }
        // Inclusive so `--timeout 0` means "one look, no waiting" instead of
        // sneaking in a poll cycle when the first read lands within the same
        // millisecond.
        if (Date.now() >= deadline) {
            throw new CliError(
                `The checkpoint did not finish within ${timeoutMinutes} minutes. ` +
                    "Keep an eye on it with: spaceboy setup checkpoints",
                EXIT_FAILURE,
            )
        }
        await sleep(pollIntervalMs)
    }
}

/**
 * Follows a repo migration until it settles: the pipeline parks at
 * AWAITING_REVIEW (the user accepts / requests changes / rejects from the
 * dashboard's migration page), so "done" here means "your move", not
 * "merged". Echoes each pipeline event once, like followSetup.
 */
async function followMigration(
    migrationId: string,
    timeoutMinutes: number,
    json: boolean,
): Promise<void> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    const seenEventIds = new Set<string>()
    for (;;) {
        const [migrationData, eventsData] = await Promise.all([
            graphqlRequest<RepoMigrationByIdData>(repoMigrationByIdQuery, {
                input: { migrationId },
            }),
            graphqlRequest<RepoMigrationEventsData>(repoMigrationEventsQuery, {
                input: { migrationId },
            }),
        ])
        for (const event of eventsData.repoMigrationEvents) {
            if (!seenEventIds.has(event.id)) {
                seenEventIds.add(event.id)
                printDiagnostic(`[${event.kind}] ${event.message}`)
            }
        }
        const migration = migrationData.repoMigrationById
        if (settledMigrationStatuses.has(migration.status)) {
            if (migration.status === "FAILED") {
                throw new CliError(
                    migration.failureReason ?? "The migration failed.",
                    EXIT_FAILURE,
                )
            }
            if (json) {
                printJson({
                    migrationId: migration.id,
                    projectId: migration.projectId,
                    status: migration.status,
                    prUrl: migration.prUrl,
                })
                return
            }
            printSuccess(
                `Migration of ${migration.sourceOwner}/${migration.sourceName} is ${
                    migration.status === "AWAITING_REVIEW"
                        ? "ready for your review"
                        : migration.status.toLowerCase()
                }.`,
            )
            if (migration.prUrl) {
                printLine(`Pull request: ${migration.prUrl}`)
            }
            printDiagnostic(
                "Accept it, request changes, or reject it from the dashboard's migration page.",
            )
            return
        }
        if (Date.now() >= deadline) {
            throw new CliError(
                `The migration did not settle within ${timeoutMinutes} minutes (status ${migration.status}). ` +
                    "Keep following it on the dashboard's migration page.",
                EXIT_FAILURE,
            )
        }
        await sleep(pollIntervalMs)
    }
}

/**
 * The latest SITE_PUBLISHING event's decline code, when the automatic
 * publish is not coming (mirrors the web/iOS publishBlock read): a decline
 * carries a reason/reasonCode and no deploy/build id or merge note.
 */
export function publishDeclineCode(events: GqlSetupEvent[]): string | undefined {
    const latest = [...events].reverse().find((event) => event.kind === "SITE_PUBLISHING")
    if (!latest?.metadata) {
        return undefined
    }
    let metadata: Record<string, unknown>
    try {
        metadata = JSON.parse(latest.metadata) as Record<string, unknown>
    } catch {
        return undefined
    }
    const isRunningPublish =
        typeof metadata.environmentDeployId === "string" || typeof metadata.iosBuildId === "string"
    const isMergeNote = typeof metadata.mergedBranch === "string"
    if (isRunningPublish || isMergeNote) {
        return undefined
    }
    if (typeof metadata.reasonCode === "string" && metadata.reasonCode.length > 0) {
        return metadata.reasonCode
    }
    return typeof metadata.reason === "string" && metadata.reason.length > 0
        ? "DECLINED"
        : undefined
}

/**
 * Follows the post-setup automatic dev publish to its terminal status. A
 * recorded decline (auto-publish off, credit/plan gates) means the publish
 * is not coming — return immediately instead of spinning out the full wait.
 */
async function waitForLivePublish(
    draftId: string,
    draft: GqlSetupDraft,
    alreadyNarratedStatus?: string,
): Promise<GqlSetupDraft> {
    const deadline = Date.now() + publishWaitMs
    let lastStatus: string | undefined = alreadyNarratedStatus
    let current = draft
    for (;;) {
        const deploy = current.liveDeploy
        if (deploy && deploy.status !== lastStatus) {
            lastStatus = deploy.status
            printDiagnostic(`Publishing to your development environment: ${deploy.status}`)
        }
        if (deploy && terminalDeployStatuses.has(deploy.status)) {
            return current
        }
        if (Date.now() > deadline) {
            return current
        }
        if (!deploy) {
            const eventsData = await graphqlRequest<SetupEventsData>(setupEventsQuery, {
                input: { draftId },
            })
            if (publishDeclineCode(eventsData.projectSetupEvents) !== undefined) {
                return current
            }
        }
        await sleep(pollIntervalMs)
        const data = await graphqlRequest<SetupDraftByIdData>(setupDraftByIdQuery, {
            input: { draftId },
        })
        current = data.projectSetupDraftById
    }
}

async function resolveLatestDraftId(): Promise<string> {
    const data = await graphqlRequest<SetupDraftsData>(setupDraftsQuery, {
        input: { limit: 1, includeFinished: true },
    })
    const latest = data.projectSetupDrafts[0]
    if (!latest) {
        throw new CliError('No setups yet. Start one with: spaceboy setup start "<description>"')
    }
    return latest.id
}

/**
 * How long the current run has taken (or took): anchored on the newest
 * SETUP_REQUESTED event so a retry's clock starts from zero instead of
 * accumulating every failed attempt — the same anchoring the web progress
 * page uses.
 */
function formatSetupDuration(draft: GqlSetupDraft, events: GqlSetupEvent[]): string | undefined {
    const startedTime =
        events.filter((event) => event.kind === "SETUP_REQUESTED").at(-1)?.createdTime ??
        events[0]?.createdTime
    if (!startedTime) {
        return undefined
    }
    const endMs = terminalSetupStatuses.has(draft.status)
        ? draft.finishedAt
            ? Date.parse(draft.finishedAt)
            : undefined
        : runningSetupStatuses.has(draft.status)
          ? Date.now()
          : undefined
    if (endMs === undefined) {
        return undefined
    }
    const totalSeconds = Math.max(0, Math.round((endMs - Date.parse(startedTime)) / 1000))
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`
}

function printSetupStatus(
    draft: GqlSetupDraft,
    events: GqlSetupEvent[],
    actuals?: SetupActuals,
): void {
    printTable(
        ["DRAFT", "NAME", "STATUS", "PROJECT", "LIVE URL", "DURATION", "CREATED"],
        [
            [
                draft.id,
                draft.name ?? "-",
                draft.status,
                draft.projectId ?? "-",
                draft.liveDeploy?.resultUrl ?? "-",
                formatSetupDuration(draft, events) ?? "-",
                formatInstant(draft.createdTime),
            ],
        ],
    )
    if (actuals) {
        printDiagnostic(formatActualsLine(actuals, draft.estimatedCostMicros))
    }
    if (draft.checkpoints.length > 0) {
        printLine("")
        printCheckpointLedger(draft.checkpoints)
        const reviewable = draft.checkpoints.find(
            (checkpoint) => checkpoint.status === "awaiting_review",
        )
        if (reviewable) {
            printDiagnostic(
                `"${reviewable.title}" awaits your review. Accept it and continue with: spaceboy setup next`,
            )
        }
    }
    if (draft.briefStatus.length > 0) {
        printLine("")
        printTable(
            ["PROMISE", "STATUS"],
            draft.briefStatus.map((ask) => [ask.statement, ask.status]),
        )
    }
    if (draft.agentNarration) {
        const paragraphs = draft.agentNarration.split(/\n{2,}/)
        printLine("")
        printLine(`Agent: ${paragraphs[paragraphs.length - 1]}`)
    }
    if (draft.failureReason) {
        printDiagnostic(`Failure: ${draft.failureReason}`)
        printDiagnostic(`Retry with: spaceboy setup retry --draft ${draft.id}`)
    }
}

// Plan confirmation mirrors undeploy's typed prompt: non-interactive shells
// (CI, agents) must opt in explicitly with --yes instead of piping input.
async function promptForConfirmation(question: string): Promise<string> {
    if (!process.stdin.isTTY) {
        throw new CliError(
            "Confirming the plan needs an interactive terminal. Re-run with --yes to start without the prompt.",
            EXIT_USAGE,
        )
    }
    const { createInterface } = await import("node:readline/promises")
    const readline = createInterface({ input: process.stdin, output: process.stderr })
    try {
        return await readline.question(question)
    } finally {
        readline.close()
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
