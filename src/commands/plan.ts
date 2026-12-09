import { readFileSync } from "node:fs"
import { Command } from "commander"
import { graphqlRequest } from "../client.js"
import { CliError, EXIT_FAILURE, EXIT_USAGE } from "../errors.js"
import {
    CreateFoundationPlanData,
    FoundationPlanData,
    GqlFoundationPlan,
    GqlFoundationPlanStep,
    RetryFoundationPlanShipData,
    RetryFoundationPlanStepData,
    StartFoundationPlanData,
    createFoundationPlanMutation,
    foundationPlanQuery,
    retryFoundationPlanShipMutation,
    retryFoundationPlanStepMutation,
    startFoundationPlanMutation,
} from "../operations.js"
import { printDiagnostic, printJson, printLine, printTable } from "../output.js"
import { projectOptionDescription, requireProjectId } from "../projectLink.js"
import { newIdempotencyKey, resolveAccount } from "../resolve.js"

const pollIntervalMs = 3_000
const defaultTimeoutMinutes = 120

const yamlShapeHelp = `The plan file is minimal YAML:

  name: Ship the reporting module        # optional
  steps:
    - id: schema                          # required, unique
      prompt: Add the reports table.      # required ('prompt: |' blocks work too)
    - id: api
      label: Reports API                  # optional card label
      prompt: Build the reports endpoints.
      after: [schema]                     # optional: run after these steps land
      failure: park                       # optional: park on first red, no auto-fix
    - id: ui
      prompt: Build the reports page.
      after: [schema]
      output: |                           # optional node contract: a JSON Schema
        { "type": "object",
          "required": ["route"],
          "properties": { "route": { "type": "string" } } }
    - id: check-ui
      kind: review                        # verifier node: judges landed work
      prompt: Verify the reports page renders real data.
      after: [ui]
      target: ui                          # optional: which prerequisite to judge
    - id: migrate
      prompt: Migrate the file at {{item}} to the new API.
      after: [schema]
      foreach: schema                     # fan-out: one child per item of schema's output
      path: files                         # optional: dot path to the array in that output
      cap: 10                             # optional: most children to materialize
    - id: hotfix
      prompt: Apply the minimal fix the triage identified.
      after: [triage]
      when: triage.route == "fix"         # conditional edge: skip unless the condition holds
    - id: check-fix
      kind: review
      prompt: Verify the fix fully resolves the reported problem.
      after: [hotfix]
      target: hotfix
      rounds: 3                           # revision budget: auto-iterate on rejection
    - id: audit
      prompt: Audit the module and report a quality score.
      output: |
        { "type": "object", "required": ["score"],
          "properties": { "score": { "type": "number" } } }
      export: audit                       # write the landed output into plan memory at this path
    - id: polish
      kind: review
      prompt: Verify the module is production quality.
      after: [audit]
      target: audit
      rounds: 8
      until: score > 85                   # convergence: stop iterating once the verdict scores past this

Steps with no 'after' launch in parallel when the plan starts (the
project's task slots throttle them). A step launches only after every
step it names has merged cleanly into the shared sandbox — steps do not
promote or deploy individually. When every step has landed, one final
promotion ships all of the plan's work to main (release checks, merge,
deploy, CI verification), and the plan completes only when that single
merge is CI-verified. A step whose task parks blocks its dependents and
parks the plan; a failed ship parks the plan at "__ship__" (recover with
'spaceboy plan retry-ship').

A step with an 'output' contract must end its agent's final reply with a
fenced JSON block satisfying that schema; the validated payload flows to
dependent steps verbatim (the typed edge). An invalid reply gets one
automatic correction run, then parks the step.

A 'kind: review' step is a verifier node: a fresh-context read-only agent
independently judges whether the prerequisite steps' landed work satisfies
what was asked (the step's prompt is the verification focus; 'target'
narrows it to one prerequisite). An approved verdict lands the step; a
rejected one parks it — blocking dependents. Review steps cannot declare
an 'output' contract: their output is always the verdict.

A 'foreach' step is a fan-out template: instead of launching, it
materializes one child step per item of the named prerequisite's
structured output ('path' descends to the array; 'cap' bounds the burst).
Its prompt is the per-child instruction — {{item}} is replaced with the
assigned item, or the item is appended when omitted. Its 'output'
contract, if any, is the PER-CHILD contract; the step lands as the fan-in
with the children's outputs aggregated in item order.

A 'when' condition is a conditional edge: "source.path OP value", where
the source (a step from 'after') must have declared an 'output' contract —
or the literal "memory" to test the plan's shared memory instead.
Ops: ==, !=, >, <, contains, exists, not-exists, non-empty. When the
condition evaluates false against the source's landed output, the step is
SKIPPED — a pruned branch that still satisfies dependents, so joins run
and conditions reading a skipped step evaluate false (branches
cascade-skip). Route by giving a decider step an enum output field and
gating one step per branch on its value.

'rounds' on a 'kind: review' step (requires 'target'; max 10) is the
revision budget: on a rejected verdict with rounds remaining, the target
step automatically relaunches with the verifier's findings and is
re-reviewed, instead of parking. The budget spent, it parks as usual.
Beyond 3 rounds the plan pauses for consent every 3 rounds ('spaceboy plan
retry' resumes), and non-improving verdict scores park early.

'export' writes the step's landed output into the plan's shared memory at
the given dot path — later steps' prompts carry the memory, and 'when'
conditions with source "memory" can branch on it. Requires an 'output'
contract, 'kind: review', or 'foreach'.

'until' on a 'kind: review' step with 'rounds' above 1 is the convergence
predicate: "path OP value" over the verifier's verdict (which then carries
a 0-100 'score'). A rejection that already satisfies it lands as
converged instead of iterating on, e.g. 'until: score > 85'.`

export interface PlanFileStep {
    id: string
    prompt: string
    label?: string
    after: string[]
    failure?: "park"
    /** JSON text of the step's output contract (a JSON Schema). */
    outputSchemaJson?: string
    /** The verifier node kind ('kind: review'); absent means a work step. */
    kind?: "REVIEW"
    /** REVIEW only: which prerequisite the review judges. */
    reviewTarget?: string
    /** Fan-out: the prerequisite whose output provides the items ('foreach'). */
    expandFrom?: string
    /** Fan-out: dot path to the item array inside the source's output ('path'). */
    expandPath?: string
    /** Fan-out: most children to materialize ('cap'). */
    expandCap?: number
    /** Conditional edge ('when: source.path OP value'), parsed into parts. */
    when?: { source: string; path?: string; op: PlanWhenOp; value?: string }
    /** REVIEW only: the verdict-round budget ('rounds'). */
    maxRounds?: number
    /** Memory export: the dot path in plan memory the output lands at ('export'). */
    exportPath?: string
    /** REVIEW only: the convergence predicate over the verdict ('until'). */
    until?: { path?: string; op: PlanWhenOp; value?: string }
}

export type PlanWhenOp =
    | "EXISTS"
    | "NOT_EXISTS"
    | "EQUALS"
    | "NOT_EQUALS"
    | "CONTAINS"
    | "NON_EMPTY"
    | "GT"
    | "LT"

export interface PlanFile {
    name?: string
    steps: PlanFileStep[]
}

export function registerPlanCommands(program: Command): void {
    const plan = program
        .command("plan")
        .description(
            "Plans: a dependency graph of tracked tasks, run to completion. "
                + "See 'spaceboy plan run --help' for the YAML shape.",
        )

    plan.command("run <file>")
        .description("Create and start a plan from a YAML file, then follow it until it settles")
        .option("--project <projectId>", projectOptionDescription)
        .option("--name <name>", "Plan name (overrides the file's)")
        .option("--model <model>", "Execution model the steps' workspace pods run on")
        .option("--detach", "Create and start, but do not follow")
        .option(
            "--timeout <minutes>",
            "How long to follow before giving up",
            String(defaultTimeoutMinutes),
        )
        .addHelpText("after", `\n${yamlShapeHelp}`)
        .action(
            async (
                file: string,
                options: {
                    project?: string
                    name?: string
                    model?: string
                    detach?: boolean
                    timeout: string
                },
            ) => {
                const json = program.opts<{ json?: boolean }>().json === true
                const projectId = requireProjectId(options.project)
                let source: string
                try {
                    source = readFileSync(file, "utf8")
                } catch {
                    throw new CliError(`Could not read plan file "${file}".`, EXIT_USAGE)
                }
                const parsed = parsePlanYaml(source)
                const account = await resolveAccount()
                const created = await graphqlRequest<CreateFoundationPlanData>(
                    createFoundationPlanMutation,
                    {
                        input: {
                            accountId: account.id,
                            projectId,
                            name: options.name ?? parsed.name,
                            origin: "CLI",
                            stepModel: options.model,
                            steps: parsed.steps.map((step) => ({
                                key: step.id,
                                prompt: step.prompt,
                                label: step.label,
                                after: step.after,
                                failurePolicy:
                                    step.failure === "park" ? "PARK_IMMEDIATELY" : undefined,
                                outputSchemaJson: step.outputSchemaJson,
                                kind: step.kind,
                                reviewTarget: step.reviewTarget,
                                expand: step.expandFrom
                                    ? {
                                          from: step.expandFrom,
                                          path: step.expandPath,
                                          cap: step.expandCap,
                                      }
                                    : undefined,
                                when: step.when,
                                maxRounds: step.maxRounds,
                                exports: step.exportPath
                                    ? { path: step.exportPath }
                                    : undefined,
                                until: step.until,
                            })),
                            idempotencyKey: newIdempotencyKey(),
                        },
                    },
                )
                const started = await graphqlRequest<StartFoundationPlanData>(
                    startFoundationPlanMutation,
                    { input: { planId: created.createFoundationPlan.id } },
                )
                const startedPlan = started.startFoundationPlan
                printDiagnostic(
                    `Plan ${startedPlan.id}: ${startedPlan.name} `
                        + `(${startedPlan.steps.length} steps)`,
                )
                if (options.detach) {
                    if (json) {
                        printJson(startedPlan)
                    } else {
                        printPlanDetail(startedPlan)
                        printDiagnostic(`Follow it with: spaceboy plan show ${startedPlan.id}`)
                    }
                    return
                }
                const settled = await watchPlan(startedPlan.id, Number(options.timeout))
                if (json) {
                    printJson(settled)
                } else {
                    printPlanDetail(settled)
                }
                if (settled.status !== "COMPLETED") {
                    throw new CliError(planFailureMessage(settled), EXIT_FAILURE)
                }
            },
        )

    plan.command("show <planId>")
        .description("One plan with live per-step status")
        .action(async (planId: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<FoundationPlanData>(foundationPlanQuery, {
                input: { planId },
            })
            if (json) {
                printJson(data.foundationPlan)
            } else {
                printPlanDetail(data.foundationPlan)
            }
        })

    plan.command("retry <planId> <stepKey>")
        .description(
            "Retry a PARKED step with a fresh task attempt; the plan resumes and advances",
        )
        .action(async (planId: string, stepKey: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<RetryFoundationPlanStepData>(
                retryFoundationPlanStepMutation,
                { input: { planId, stepKey } },
            )
            if (json) {
                printJson(data.retryFoundationPlanStep)
            } else {
                printPlanDetail(data.retryFoundationPlanStep)
            }
        })

    plan.command("retry-ship <planId>")
        .description(
            "Retry a plan parked at its ship phase: mints a fresh end-of-plan promotion",
        )
        .action(async (planId: string) => {
            const json = program.opts<{ json?: boolean }>().json === true
            const data = await graphqlRequest<RetryFoundationPlanShipData>(
                retryFoundationPlanShipMutation,
                { input: { planId } },
            )
            if (json) {
                printJson(data.retryFoundationPlanShip)
            } else {
                printPlanDetail(data.retryFoundationPlanShip)
            }
        })
}

// The plan's own resting states; running tasks inside a PARKED plan are
// the user's problem now, so the watch returns rather than spins.
const terminalPlanStatuses = new Set(["COMPLETED", "PARKED", "CANCELED"])

/**
 * Polls the plan until it settles, echoing each step's status transitions
 * to stderr — the tasks-watch pattern, one line per step change.
 */
async function watchPlan(planId: string, timeoutMinutes: number): Promise<GqlFoundationPlan> {
    const deadline = Date.now() + timeoutMinutes * 60_000
    const lastStatuses = new Map<string, string>()
    let lastShipStatus: string | undefined
    for (;;) {
        const data = await graphqlRequest<FoundationPlanData>(foundationPlanQuery, {
            input: { planId },
        })
        const plan = data.foundationPlan
        for (const step of plan.steps) {
            if (lastStatuses.get(step.key) !== step.status) {
                lastStatuses.set(step.key, step.status)
                printDiagnostic(formatStepLine(step))
            }
        }
        if (lastShipStatus !== plan.ship.status && plan.ship.status !== "PENDING") {
            lastShipStatus = plan.ship.status
            printDiagnostic(
                `Ship: ${plan.ship.status}`
                    + `${plan.ship.taskId ? ` (task ${plan.ship.taskId})` : ""}`,
            )
        }
        if (terminalPlanStatuses.has(plan.status)) {
            return plan
        }
        if (Date.now() > deadline) {
            throw new CliError(
                `The plan did not settle within ${timeoutMinutes} minutes. `
                    + `Check on it with: spaceboy plan show ${planId}`,
            )
        }
        await sleep(pollIntervalMs)
    }
}

/** The server's reserved parked-at key for the ship phase. */
const shipPhaseKey = "__ship__"

function planFailureMessage(plan: GqlFoundationPlan): string {
    if (plan.status === "PARKED" && plan.parkedAtStepKey === shipPhaseKey) {
        return (
            "The plan parked at its ship phase"
            + `${plan.ship.taskId ? ` (task ${plan.ship.taskId})` : ""}: `
            + "the steps' work is safe on the sandbox. "
            + `Retry with: spaceboy plan retry-ship ${plan.id}`
        )
    }
    if (plan.status === "PARKED") {
        const blocked = plan.steps.find((step) => step.key === plan.parkedAtStepKey)
        return (
            `The plan parked at step "${plan.parkedAtStepKey}"`
            + `${blocked?.taskId ? ` (task ${blocked.taskId})` : ""}: `
            + "resolve the blocked task, then re-run the remaining steps."
        )
    }
    return `The plan ended with status ${plan.status}.`
}

function printPlanDetail(plan: GqlFoundationPlan): void {
    printLine(`${plan.name}`)
    printLine(`  id:      ${plan.id}`)
    printLine(
        `  status:  ${plan.status}`
            + `${
                plan.parkedAtStepKey === shipPhaseKey
                    ? " (at the ship phase)"
                    : plan.parkedAtStepKey
                      ? ` (at step "${plan.parkedAtStepKey}")`
                      : ""
            }`,
    )
    printLine(`  project: ${plan.projectId}`)
    printLine(
        `  ship:    ${plan.ship.status}`
            + `${plan.ship.taskId ? ` (task ${plan.ship.taskId})` : ""}`
            + `${plan.ship.shippedSha ? ` ${plan.ship.shippedSha.slice(0, 7)}` : ""}`,
    )
    printLine("")
    printTable(
        ["STEP", "STATUS", "AFTER", "TASK", "LANDED", "LABEL"],
        plan.steps.map((step) => [
            step.key,
            step.status,
            step.after.length > 0 ? step.after.join(",") : "-",
            step.taskId ?? "-",
            step.landedSha ? step.landedSha.slice(0, 7) : "-",
            step.label,
        ]),
    )
}

function formatStepLine(step: GqlFoundationPlanStep): string {
    return `Step ${step.key}: ${step.status}${step.taskId ? ` (task ${step.taskId})` : ""}`
}

/**
 * Parses the plan file: the minimal YAML subset the help text documents —
 * a top-level `name` scalar and a `steps` list whose items carry scalar
 * `id`/`prompt`/`label`/`failure`, an `after` list (inline `[a, b]` or
 * block form), and `prompt: |` block scalars. Deliberately not a YAML
 * engine: anything outside the documented shape is a loud error, not a
 * silent misread.
 */
export function parsePlanYaml(source: string): PlanFile {
    const lines = source.split(/\r?\n/)
    let name: string | undefined
    const steps: PlanFileStep[] = []
    let current: Partial<PlanFileStep> & { after?: string[] } | undefined
    let inSteps = false
    let index = 0

    const finishStep = (): void => {
        if (!current) {
            return
        }
        if (!current.id?.trim()) {
            throw new CliError("Every plan step needs an 'id'.", EXIT_USAGE)
        }
        if (!current.prompt?.trim()) {
            throw new CliError(`Step "${current.id}" needs a 'prompt'.`, EXIT_USAGE)
        }
        if (current.outputSchemaJson !== undefined) {
            // A loud parse error here beats a server rejection later: the
            // 'output' block must be JSON text of a JSON Schema object.
            let parsed: unknown
            try {
                parsed = JSON.parse(current.outputSchemaJson)
            } catch {
                throw new CliError(
                    `Step "${current.id}": the 'output' block is not valid JSON.`,
                    EXIT_USAGE,
                )
            }
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                throw new CliError(
                    `Step "${current.id}": the 'output' block must be a JSON object (a JSON Schema).`,
                    EXIT_USAGE,
                )
            }
        }
        if (current.kind === "REVIEW" && current.outputSchemaJson !== undefined) {
            throw new CliError(
                `Step "${current.id}": review steps cannot declare an 'output' contract — `
                    + "their output is always the verdict.",
                EXIT_USAGE,
            )
        }
        if (current.reviewTarget !== undefined && current.kind !== "REVIEW") {
            throw new CliError(
                `Step "${current.id}": 'target' is only valid on a 'kind: review' step.`,
                EXIT_USAGE,
            )
        }
        if (current.expandFrom !== undefined && current.kind === "REVIEW") {
            throw new CliError(
                `Step "${current.id}": a review step cannot also be a 'foreach' fan-out.`,
                EXIT_USAGE,
            )
        }
        if (current.expandFrom === undefined
            && (current.expandPath !== undefined || current.expandCap !== undefined)) {
            throw new CliError(
                `Step "${current.id}": 'path' and 'cap' are only valid with 'foreach'.`,
                EXIT_USAGE,
            )
        }
        if (current.expandFrom !== undefined
            && !(current.after ?? []).includes(current.expandFrom)) {
            throw new CliError(
                `Step "${current.id}": the 'foreach' step "${current.expandFrom}" must also `
                    + "be in 'after'.",
                EXIT_USAGE,
            )
        }
        if (current.when !== undefined
            && current.when.source !== "memory"
            && !(current.after ?? []).includes(current.when.source)) {
            throw new CliError(
                `Step "${current.id}": the 'when' source "${current.when.source}" must also `
                    + "be in 'after' (or the literal \"memory\").",
                EXIT_USAGE,
            )
        }
        if (current.exportPath !== undefined
            && current.outputSchemaJson === undefined
            && current.kind !== "REVIEW"
            && current.expandFrom === undefined) {
            throw new CliError(
                `Step "${current.id}": 'export' needs something structured to export — an `
                    + "'output' contract, 'kind: review', or 'foreach'.",
                EXIT_USAGE,
            )
        }
        if (current.until !== undefined) {
            if (current.kind !== "REVIEW") {
                throw new CliError(
                    `Step "${current.id}": 'until' is only valid on a 'kind: review' step.`,
                    EXIT_USAGE,
                )
            }
            if ((current.maxRounds ?? 1) <= 1) {
                throw new CliError(
                    `Step "${current.id}": 'until' needs 'rounds' above 1 — convergence only `
                        + "means something when the review can iterate.",
                    EXIT_USAGE,
                )
            }
        }
        if (current.maxRounds !== undefined) {
            if (current.kind !== "REVIEW") {
                throw new CliError(
                    `Step "${current.id}": 'rounds' is only valid on a 'kind: review' step.`,
                    EXIT_USAGE,
                )
            }
            if (current.maxRounds > 1 && current.reviewTarget === undefined) {
                throw new CliError(
                    `Step "${current.id}": 'rounds' above 1 needs a 'target' — the platform `
                        + "must know which step to relaunch for a revision run.",
                    EXIT_USAGE,
                )
            }
        }
        steps.push({
            id: current.id,
            prompt: current.prompt.trim(),
            label: current.label,
            after: current.after ?? [],
            failure: current.failure,
            outputSchemaJson: current.outputSchemaJson,
            kind: current.kind,
            reviewTarget: current.reviewTarget,
            expandFrom: current.expandFrom,
            expandPath: current.expandPath,
            expandCap: current.expandCap,
            when: current.when,
            maxRounds: current.maxRounds,
            exportPath: current.exportPath,
            until: current.until,
        })
        current = undefined
    }

    while (index < lines.length) {
        const raw = lines[index] ?? ""
        const line = raw.replace(/\t/g, "    ")
        index += 1
        if (!line.trim() || line.trim().startsWith("#")) {
            continue
        }
        const indent = line.length - line.trimStart().length
        const trimmed = line.trim()

        if (indent === 0) {
            if (trimmed === "steps:") {
                inSteps = true
                continue
            }
            const scalar = matchScalar(trimmed)
            if (scalar?.key === "name") {
                inSteps = false
                name = scalar.value
                continue
            }
            throw new CliError(
                `Unexpected top-level line in the plan file: "${trimmed}". `
                    + "Expected 'name:' or 'steps:'.",
                EXIT_USAGE,
            )
        }
        if (!inSteps) {
            throw new CliError(
                `Unexpected indented line outside 'steps:': "${trimmed}".`,
                EXIT_USAGE,
            )
        }

        let itemLine = trimmed
        if (itemLine.startsWith("- ")) {
            finishStep()
            current = {}
            itemLine = itemLine.slice(2).trim()
            if (!itemLine) {
                continue
            }
        } else if (!current) {
            throw new CliError(
                `Expected a '- id: ...' list item under 'steps:', got "${trimmed}".`,
                EXIT_USAGE,
            )
        }

        const scalar = matchScalar(itemLine)
        if (!scalar) {
            throw new CliError(`Could not parse plan step line: "${itemLine}".`, EXIT_USAGE)
        }
        switch (scalar.key) {
            case "id":
                current!.id = scalar.value
                break
            case "label":
                current!.label = scalar.value
                break
            case "prompt":
                if (scalar.value === "|" || scalar.value === "") {
                    const block = readBlockScalar(lines, index, indent)
                    current!.prompt = block.text
                    index = block.nextIndex
                } else {
                    current!.prompt = scalar.value
                }
                break
            case "after":
                if (scalar.value.startsWith("[")) {
                    current!.after = parseInlineList(scalar.value)
                } else if (scalar.value === "") {
                    const block = readBlockList(lines, index, indent)
                    current!.after = block.items
                    index = block.nextIndex
                } else {
                    current!.after = [scalar.value]
                }
                break
            case "failure":
                if (scalar.value !== "park") {
                    throw new CliError(
                        `Step failure policy must be "park" (or omitted for the default `
                            + `auto-fix-once), got "${scalar.value}".`,
                        EXIT_USAGE,
                    )
                }
                current!.failure = "park"
                break
            case "output":
                if (scalar.value === "|" || scalar.value === "") {
                    const block = readBlockScalar(lines, index, indent)
                    current!.outputSchemaJson = block.text
                    index = block.nextIndex
                } else {
                    current!.outputSchemaJson = scalar.value
                }
                break
            case "kind":
                if (scalar.value.toLowerCase() === "work") {
                    break
                }
                if (scalar.value.toLowerCase() !== "review") {
                    throw new CliError(
                        `Step kind must be "review" (or omitted for a work step), `
                            + `got "${scalar.value}".`,
                        EXIT_USAGE,
                    )
                }
                current!.kind = "REVIEW"
                break
            case "target":
                current!.reviewTarget = scalar.value
                break
            case "foreach":
                current!.expandFrom = scalar.value
                break
            case "path":
                current!.expandPath = scalar.value
                break
            case "cap": {
                const cap = Number(scalar.value)
                if (!Number.isInteger(cap) || cap < 1) {
                    throw new CliError(
                        `Step "cap" must be a positive integer, got "${scalar.value}".`,
                        EXIT_USAGE,
                    )
                }
                current!.expandCap = cap
                break
            }
            case "when":
                current!.when = parseWhenExpression(scalar.value)
                break
            case "export":
                current!.exportPath = scalar.value
                break
            case "until":
                current!.until = parseUntilExpression(scalar.value)
                break
            case "rounds": {
                const rounds = Number(scalar.value)
                if (!Number.isInteger(rounds) || rounds < 1) {
                    throw new CliError(
                        `Step "rounds" must be a positive integer, got "${scalar.value}".`,
                        EXIT_USAGE,
                    )
                }
                current!.maxRounds = rounds
                break
            }
            default:
                throw new CliError(
                    `Unknown plan step key "${scalar.key}". `
                        + "Steps take: id, prompt, label, after, failure, output, kind, "
                        + "target, foreach, path, cap, when, rounds, export, until.",
                    EXIT_USAGE,
                )
        }
    }
    finishStep()
    if (steps.length === 0) {
        throw new CliError("The plan file has no steps.", EXIT_USAGE)
    }
    return { name, steps }
}

/** The 'when' expression's op words/symbols -> the platform's op enum. */
const whenOps: Record<string, PlanWhenOp> = {
    "==": "EQUALS",
    "!=": "NOT_EQUALS",
    ">": "GT",
    "<": "LT",
    contains: "CONTAINS",
    exists: "EXISTS",
    "not-exists": "NOT_EXISTS",
    "non-empty": "NON_EMPTY",
}

const whenOpsNeedingValue = new Set<PlanWhenOp>(["EQUALS", "NOT_EQUALS", "CONTAINS", "GT", "LT"])

/**
 * Parses the conditional-edge expression: "source[.dot.path] OP [value]".
 * The value serializes to JSON text for the platform: quoted strings stay
 * strings, bare numbers/booleans ride as themselves, anything else is
 * treated as a string.
 */
export function parseWhenExpression(expression: string): NonNullable<PlanFileStep["when"]> {
    const match = /^(\S+)\s+(\S+)(?:\s+(.+))?$/.exec(expression.trim())
    if (!match) {
        throw new CliError(
            `Could not parse the 'when' condition "${expression}". `
                + 'Expected "source.path OP value", e.g. \'when: triage.route == "fix"\'.',
            EXIT_USAGE,
        )
    }
    const [, sourcePath, opWord, rawValue] = match
    const op = whenOps[opWord!.toLowerCase()] ?? whenOps[opWord!]
    if (!op) {
        throw new CliError(
            `Unknown 'when' op "${opWord}". `
                + `Ops: ${Object.keys(whenOps).join(", ")}.`,
            EXIT_USAGE,
        )
    }
    const needsValue = whenOpsNeedingValue.has(op)
    if (needsValue && rawValue === undefined) {
        throw new CliError(`The 'when' op "${opWord}" needs a value to compare against.`, EXIT_USAGE)
    }
    if (!needsValue && rawValue !== undefined) {
        throw new CliError(`The 'when' op "${opWord}" takes no value.`, EXIT_USAGE)
    }
    const [source, ...pathSegments] = sourcePath!.split(".")
    if (!source) {
        throw new CliError(`The 'when' condition needs a source step, got "${sourcePath}".`, EXIT_USAGE)
    }
    return {
        source,
        ...(pathSegments.length > 0 ? { path: pathSegments.join(".") } : {}),
        op,
        ...(rawValue !== undefined ? { value: whenValueAsJson(rawValue) } : {}),
    }
}

/**
 * Parses the convergence predicate: "[path] OP [value]" over the review's
 * verdict — the subject is always the verdict itself, so unlike 'when'
 * there is no source step, and a bare presence op ("exists") needs no
 * path. Value serialization matches parseWhenExpression.
 */
export function parseUntilExpression(expression: string): NonNullable<PlanFileStep["until"]> {
    const tokens = expression.trim().split(/\s+/)
    const resolveOp = (word: string): PlanWhenOp | undefined =>
        whenOps[word.toLowerCase()] ?? whenOps[word]
    // "score > 85" (path op value) | "score exists" (path op) | "non-empty" (op)
    const firstAsOp = tokens[0] !== undefined ? resolveOp(tokens[0]) : undefined
    const path = firstAsOp === undefined ? tokens[0] : undefined
    const opWord = firstAsOp === undefined ? tokens[1] : tokens[0]
    const rawValue =
        tokens.slice(firstAsOp === undefined ? 2 : 1).join(" ").trim() || undefined
    const op = opWord !== undefined ? resolveOp(opWord) : undefined
    if (!op) {
        throw new CliError(
            `Could not parse the 'until' condition "${expression}". `
                + `Expected "path OP value", e.g. 'until: score > 85'. `
                + `Ops: ${Object.keys(whenOps).join(", ")}.`,
            EXIT_USAGE,
        )
    }
    const needsValue = whenOpsNeedingValue.has(op)
    if (needsValue && rawValue === undefined) {
        throw new CliError(
            `The 'until' op "${opWord}" needs a value to compare against.`,
            EXIT_USAGE,
        )
    }
    if (!needsValue && rawValue !== undefined) {
        throw new CliError(`The 'until' op "${opWord}" takes no value.`, EXIT_USAGE)
    }
    return {
        ...(path !== undefined ? { path } : {}),
        op,
        ...(rawValue !== undefined ? { value: whenValueAsJson(rawValue) } : {}),
    }
}

/** The shared value serialization for 'when'/'until' comparison operands. */
function whenValueAsJson(rawValue: string): string {
    const trimmed = rawValue.trim()
    if (
        (trimmed.startsWith('"') && trimmed.endsWith('"'))
        || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
        return JSON.stringify(unquote(trimmed))
    }
    if (trimmed === "true" || trimmed === "false" || trimmed === "null") {
        return trimmed
    }
    if (trimmed !== "" && Number.isFinite(Number(trimmed))) {
        return trimmed
    }
    return JSON.stringify(trimmed)
}

function matchScalar(line: string): { key: string; value: string } | undefined {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/.exec(line)
    if (!match) {
        return undefined
    }
    return { key: match[1]!, value: unquote(match[2]!.trim()) }
}

function unquote(value: string): string {
    if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
        || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
        return value.slice(1, -1)
    }
    return value
}

function parseInlineList(value: string): string[] {
    if (!value.endsWith("]")) {
        throw new CliError(`Could not parse list "${value}".`, EXIT_USAGE)
    }
    const inner = value.slice(1, -1).trim()
    if (!inner) {
        return []
    }
    return inner.split(",").map((entry) => unquote(entry.trim()))
}

/** Collects the deeper-indented lines of a `prompt: |` block scalar. */
function readBlockScalar(
    lines: string[],
    startIndex: number,
    keyIndent: number,
): { text: string; nextIndex: number } {
    const collected: string[] = []
    let blockIndent: number | undefined
    let index = startIndex
    while (index < lines.length) {
        const line = (lines[index] ?? "").replace(/\t/g, "    ")
        if (!line.trim()) {
            collected.push("")
            index += 1
            continue
        }
        const indent = line.length - line.trimStart().length
        if (indent <= keyIndent) {
            break
        }
        blockIndent = blockIndent ?? indent
        collected.push(line.slice(blockIndent))
        index += 1
    }
    // Interior blank lines survive; trailing ones do not.
    while (collected.length > 0 && collected[collected.length - 1] === "") {
        collected.pop()
    }
    return { text: collected.join("\n"), nextIndex: index }
}

/** Collects the `- item` lines of a block-form `after:` list. */
function readBlockList(
    lines: string[],
    startIndex: number,
    keyIndent: number,
): { items: string[]; nextIndex: number } {
    const items: string[] = []
    let index = startIndex
    while (index < lines.length) {
        const line = (lines[index] ?? "").replace(/\t/g, "    ")
        if (!line.trim()) {
            index += 1
            continue
        }
        const indent = line.length - line.trimStart().length
        if (indent <= keyIndent || !line.trim().startsWith("- ")) {
            break
        }
        items.push(unquote(line.trim().slice(2).trim()))
        index += 1
    }
    return { items, nextIndex: index }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
