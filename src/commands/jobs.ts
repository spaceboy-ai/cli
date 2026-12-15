import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import type { DeployInProgressRefusal } from "../client.js"
import { addDeployedEnvironmentOptions, DeployedEnvironmentOptions, resolveDeployedEnvironmentId } from "../deployedEnvironment.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE, EXIT_WAIT_ENDED } from "../errors.js"
import {
    EnvironmentJobRunsData,
    environmentJobRunsQuery,
    GqlEnvironmentJobRun,
    RequestJobsTickData,
    requestJobsTickMutation,
} from "../operations.js"
import { formatInstant, printDiagnostic, printJson, printLine, printTable } from "../output.js"
import { waitForDeploy } from "./deploy.js"

/**
 * How `jobs run` follows the run it started. `graceMs`: how long after the
 * tick a run of the job may take to appear before the command concludes the
 * tick did not run it (its latest due time already had a run). `skewMs`: a
 * run started this much before the request still counts as this tick's (the
 * app's and the platform's clocks). Mutable for tests.
 */
export const jobsPolling = { intervalMs: 3_000, graceMs: 30_000, skewMs: 5_000 }

const defaultRunTimeoutMinutes = 10

/**
 * `spaceboy jobs`: the scheduled jobs of a deployed environment (the JOBS
 * capability). A job runs from the environment's scheduler, which ticks every
 * 5 minutes (and once right after each successful deploy); each tick runs
 * every registered job whose latest due time has no run yet and records the
 * run in the job_runs table.
 */
export function registerJobsCommands(program: Command): void {
    const jobs = program
        .command("jobs")
        .description("Run a deployed environment's scheduled jobs now and read their runs (the JOBS capability)")

    addDeployedEnvironmentOptions(
        jobs
            .command("run")
            .description(
                "Tick the environment's jobs now and wait for <name>'s run: exit 0 when it SUCCEEDED (or already ran for its latest due time), 1 when it FAILED. " +
                    "Waits for a deploy of the environment in progress first. Each due time runs once, so a job that already ran for its latest due time is reported, not run again",
            )
            .argument("<name>", "The job's name, as registered in firebase/functions/src/Jobs/JobsRegistry.ts")
            .option("--timeout <minutes>", "How long to wait for a deploy in progress and for the run to finish", String(defaultRunTimeoutMinutes))
            .option("--no-wait", "Return once the tick is requested; read the run later with `spaceboy jobs runs <name>`")
            .addHelpText("after", "\nExample:\n  spaceboy jobs run sync-traffic --environment development"),
    ).action(async (name: string, options: DeployedEnvironmentOptions & { timeout: string; wait: boolean }) => {
        const json = program.opts<{ json?: boolean }>().json === true
        const timeoutMinutes = Number(options.timeout)
        if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
            throw new CliError(`--timeout takes a positive number of minutes, not "${options.timeout}".`, EXIT_USAGE)
        }
        const deadline = Date.now() + timeoutMinutes * 60_000
        const environmentId = await resolveDeployedEnvironmentId(options)
        const tick = await requestTickAfterDeploys(environmentId, timeoutMinutes)
        const requestedAt = tick.requestedAt
        if (!options.wait) {
            if (json) {
                printJson({ environmentId, jobName: name, requestedAt, outcome: "REQUESTED", next: runsCommand(name, options) })
            } else {
                printLine(`Tick requested at ${formatInstant(requestedAt)}. Read the run with: ${runsCommand(name, options)}`)
            }
            return
        }
        printDiagnostic(`Jobs tick requested at ${formatInstant(requestedAt)}; waiting for ${name}'s run...`)
        const { run, outcome } = await followRun(environmentId, name, Date.parse(requestedAt), deadline, timeoutMinutes, options)
        // A FAILED run is one --json error value (below) carrying the run.
        if (json && run.status !== "FAILED") {
            printJson({ environmentId, jobName: name, requestedAt, outcome, run })
        } else if (!json) {
            printRuns([run])
            if (outcome === "ALREADY_RAN") {
                printDiagnostic(
                    `${name} already ran for its latest due time (${formatInstant(run.scheduledFor)}), so this tick did not run it again; it runs next at its next due time.`,
                )
            }
        }
        if (run.status === "FAILED") {
            throw new CliError(`Job ${name} FAILED: ${run.error ?? "no error recorded"}`, EXIT_FAILURE, "JOB_FAILED", undefined, { environmentId, outcome, run })
        }
    })

    addDeployedEnvironmentOptions(
        jobs
            .command("runs")
            .description("A deployed environment's job runs, newest first (the job_runs table)")
            .argument("[name]", "Only this job's runs")
            .option("--limit <count>", "How many runs", "20"),
    ).action(async (name: string | undefined, options: DeployedEnvironmentOptions & { limit: string }) => {
        const json = program.opts<{ json?: boolean }>().json === true
        const environmentId = await resolveDeployedEnvironmentId(options)
        const runs = await readRuns(environmentId, name, Number(options.limit))
        if (json) {
            printJson(runs)
            return
        }
        if (runs.length === 0) {
            printLine(name === undefined ? "(No job runs yet.)" : `(No runs of ${name} yet.)`)
            return
        }
        printRuns(runs)
    })
}

/**
 * Requests the tick; while the environment deploys (DEPLOY_IN_PROGRESS),
 * waits for that deploy and asks again, so the tick never reaches functions
 * that are still rolling out.
 */
async function requestTickAfterDeploys(environmentId: string, timeoutMinutes: number): Promise<{ requestedAt: string }> {
    for (let attempt = 1; ; attempt++) {
        try {
            const data = await graphqlRequest<RequestJobsTickData>(requestJobsTickMutation, { input: { environmentId } })
            return data.userDidRequestEnvironmentJobsTick
        } catch (error) {
            const busy = error instanceof CliError && error.apiCode === "DEPLOY_IN_PROGRESS" ? (error.details as DeployInProgressRefusal) : undefined
            if (busy === undefined || attempt >= 3) {
                throw error
            }
            const where = busy.stage ? `${busy.status} (${busy.stage})` : busy.status
            printDiagnostic(`The environment is deploying (${busy.deployId} is ${where}); the job runs once that deploy finishes.`)
            const finished = await waitForDeploy(busy.deployId, timeoutMinutes)
            if (finished.status !== "SUCCEEDED") {
                throw new CliError(
                    `Deploy ${busy.deployId} ended ${finished.status}, so the jobs were not run. See: spaceboy deploys show ${busy.deployId} --log`,
                    EXIT_FAILURE,
                    `DEPLOY_${finished.status}`,
                )
            }
        }
    }
}

/**
 * Follows the job's run after a tick requested at `requestedAt`: a run that
 * started then (or later) is this tick's, followed until it finishes. With
 * none after the grace period, the tick did not run the job: its latest due
 * time already has a run (the newest row), which is reported (and followed
 * while it still runs). No row at all: the job is not known to the app.
 */
async function followRun(
    environmentId: string,
    name: string,
    requestedAt: number,
    deadline: number,
    timeoutMinutes: number,
    options: DeployedEnvironmentOptions,
): Promise<{ run: GqlEnvironmentJobRun; outcome: "RAN" | "ALREADY_RAN" }> {
    const graceEnds = Date.now() + jobsPolling.graceMs
    let followed: string | undefined
    let outcome: "RAN" | "ALREADY_RAN" = "RAN"
    for (;;) {
        const runs = await readRuns(environmentId, name, 5)
        const newest = runs[0]
        const started = runs.find((run) => Date.parse(run.startedAt) >= requestedAt - jobsPolling.skewMs)
        if (followed === undefined && started !== undefined) {
            followed = started.id
        } else if (followed === undefined && Date.now() >= graceEnds) {
            if (newest === undefined) {
                throw new CliError(
                    `No run of ${name} appeared after the tick. Check that the job is registered under exactly this name in firebase/functions/src/Jobs/JobsRegistry.ts and pushed, ` +
                        "and see the tick's own log with: spaceboy logs --since 10m --search tick",
                    EXIT_FAILURE,
                    "JOB_RUN_NOT_FOUND",
                    { kind: "run_command", value: "spaceboy logs --since 10m --search tick" },
                    { environmentId, jobName: name },
                )
            }
            followed = newest.id
            outcome = "ALREADY_RAN"
        }
        const current = runs.find((run) => run.id === followed)
        if (current !== undefined && current.status !== "RUNNING") {
            return { run: current, outcome }
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `${name}'s run did not finish within ${timeoutMinutes} minutes; it carries on in the app. Read it later with: ${runsCommand(name, options)}`,
                EXIT_WAIT_ENDED,
                "JOB_RUN_WAIT_TIMEOUT",
                { kind: "run_command", value: runsCommand(name, options) },
                { environmentId, jobName: name, run: current ?? null },
            )
        }
        await sleep(jobsPolling.intervalMs)
    }
}

async function readRuns(environmentId: string, jobName: string | undefined, limit: number): Promise<GqlEnvironmentJobRun[]> {
    const data = await graphqlRequest<EnvironmentJobRunsData>(environmentJobRunsQuery, {
        input: { environmentId, ...(jobName !== undefined ? { jobName } : {}), limit },
    })
    return data.environmentJobRuns.runs
}

function runsCommand(name: string, options: DeployedEnvironmentOptions): string {
    const where = options.environment !== undefined ? ` --environment ${options.environment}` : options.target !== "development" ? ` --target ${options.target}` : ""
    return `spaceboy jobs runs ${name}${where}`
}

function printRuns(runs: GqlEnvironmentJobRun[]): void {
    printTable(
        ["ID", "JOB", "DUE", "STARTED", "STATUS", "ERROR"],
        runs.map((run) => [
            run.id,
            run.jobName,
            formatInstant(run.scheduledFor),
            formatInstant(run.startedAt),
            run.status,
            run.error ? run.error.split("\n")[0]!.slice(0, 80) : "-",
        ]),
    )
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
