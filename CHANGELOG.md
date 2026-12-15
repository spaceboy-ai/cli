# Changelog

## 0.11.4 (2026-12-15)

Added

- `url <function|/page> [--env development|production|<id>]` prints the
  exact public URL of a deployed endpoint (`snapshots` or the full export
  name `snapshots__request__api`) or a page on the app's site (`/snapshots`).
  `--json` gives `environmentId`, `kind`, `target` and `url`. Use it instead
  of deriving URLs by hand.

Changed

- `start` points to the one-page build guide
  (`/docs/agents/build-a-full-stack-app.md`) first, names `spaceboy url`, and
  prints a shorter next-steps list; the quickstart stays as the reference.
- Deploy notices that report a fact rather than a problem (for example
  `DEV_SIGNIN_SCOPES_GRANTED`) print as `NOTE` with a `Change:` line instead
  of `WARNING`/`Fix:`.
- `deploys` describes the `dev-service` pipeline (a development environment
  served from its own service, no functions build).
- `signin` lists `public_repo` among the GitHub scopes development grants
  without a payment method.

## 0.11.3 (2026-12-15)

Added

- `start --platforms ios|android|ios,android` turns the phone apps on in the
  downloaded checkout: it sets `platforms` in `repobot.deploy.json` (the
  field `platforms enable` writes on the server) and commits it, so the first
  `push` carries the choice. Nothing is built or charged. `--json` adds
  `platforms`. Refused with `--template blank` (no phone apps there).
- `start` takes the command to run again after a login from
  `SPACEBOY_START_RERUN` when it is set, so a wrapper such as
  `create-spaceboy-app` names itself in the hint.
- `add table|job|endpoint|env|migration` wires a table (migration, Drizzle
  mirror, domain database, row-id prefix), a scheduled job (handler,
  registry entry, `JOBS`), a public HTTP function (handler, lazy export,
  optional site route), an `env.manifest.json` entry or a correctly named
  migration into the project in the current folder. It runs the project's
  own generators (`scripts/scaffold/add.mjs`, shipped with the starter), so
  the edits match the starter version; it prints the files changed and the
  next command, and running it again changes nothing. `--dry-run` reports
  without writing; `--json` gives the result. A starter without the
  generators is told to `kernel refresh`.
- `push` runs `npm run check -- --fast` when the project's starter check
  takes it (it skips the kernel-owned web packages' and the typed client's
  typechecks); any other check runs as before.
- `jobs run <name> [--environment development]` ticks a deployed
  environment's scheduled jobs now (through its own scheduler, the call the
  5-minute schedule makes) and follows `<name>`'s run in the job_runs table:
  exit 0 when it SUCCEEDED, 1 with the job's error when it FAILED. It waits
  for a deploy of the environment in progress first, so the tick never
  reaches functions still rolling out. A job that already ran for its latest
  due time is reported (`outcome: ALREADY_RAN`), not run again. `jobs runs
  [name]` lists the runs. Needs the API of this release.
- `deploys wait <id>` (and `deploys --deploy <id> --wait`) ends with where
  the app answers, like `push`: `App:` and the endpoints, and `url` plus
  `endpoints` in `--json`. It returns on the first read that says SUCCEEDED
  (stage FINALIZING included).
- `environments ios-bundle-id [environment] [--set <id> | --clear]` shows or
  sets the iOS bundle ID an environment's backend uses as the native Sign in
  with Apple audience and the APNs topic, so an app built on your own Mac
  under your own bundle ID gets both. Default: the assigned
  `com.spaceboy.<slug>`. Owner or admin (or the member whose development
  environment it is); applies on the next deploy; `--json` gives the status.
  With an App Store Connect key connected, an ID not registered in its Apple
  team is refused; without one, the command warns which team (the Sign in
  with Apple key's) the ID must belong to. It says what a wrong ID does
  (native Sign in with Apple refused, iPhone push refused with
  DeviceTokenNotForTopic; registrations are kept). In production, a change
  to another Apple team needs `--confirm-team-change`: every Sign in with
  Apple user gets a new Apple identity. Hosted iOS builds of your own ID
  change nothing on that app on Apple (no Push Notifications change, no
  public TestFlight link; internal testers only) unless you pass
  `--allow-app-changes` (`--no-allow-app-changes` turns it off; any change
  of ID turns it off). `build ios` prints what such a build skipped.
- `start` sends one anonymous count to the API (a per-day total; nothing
  about the person, machine or project). `SPACEBOY_TELEMETRY=0` or
  `DO_NOT_TRACK=1` turns it off.
- `admin funnel [--days 14]` (hidden; platform admins only) prints the
  agent-marketing funnel per day: llms.txt and agent-docs fetches by
  user-agent class, CLI starts, and projects created through the CLI.
- `environments worker <environment> [--on|--off] [--confirm-charge <usd>]`
  shows or changes the background worker of a production environment: one
  always-on instance running the app's worker loop, off unless the project
  declares `WORKER` and the add-on is on. The price is stated first and
  charged only with `--confirm-charge` equal to it (exit 4 otherwise, nothing
  charged); with no card it prints the one card link and waits. Status shows
  whether the worker is on, declared and running.

Changed

- `push` runs the project's `npm run check` alongside the packing, the upload
  and the server's preflight instead of before them, and waits for it only
  before the commit and pull request: a push spends about the check's time
  less (40 s down to 26 s measured with a 9 s check). A failing check still
  stops the push with nothing committed, opened or merged, with the same
  error (`CHECK_FAILED` / `CHECK_TIMEOUT`, now worded "Stopped before
  merging"), and the uploaded adoption is cancelled. The check runs in its
  own process group, which is killed when the push ends early (packing or
  the upload failed), on Ctrl-C and SIGTERM, and when the CLI exits: nothing
  of it outlives the push, and a failed upload no longer waits for it. When
  the check passes, the folder is asked again: changes the check (or anyone)
  made while it ran are named as not in the push.

- `integrations signin github|google status` says, when nothing is
  connected, that development environments sign in through Spaceboy's
  shared development client (and which scopes it may request); `--json`
  carries it as `development`. Production still needs your own client
  (`connect`).
- A charge an API key asks for (`billing publish`, `deploy --target
  production`, `billing capacity add|auto`, `environments keep-warm`, the
  worker, `topup --charge`) now waits for a person: with `--confirm-charge`
  the server answers with one approval link, the command prints it (and a
  `person_approval` JSON line with `--json`), waits, and repeats the request
  once an owner or admin approves. `--confirm-charge` alone no longer charges
  a card. No CLI change was needed for the wait (0.11.0 has it); the option
  help says so.
- `start --json` leads with `blocked` when the first development deploy
  would be refused (`reason`, `message`, `ask`, `options` with `command`,
  `costsMoney`, `deletesData`), and its `next` says to stop and ask the
  person instead of "build, commit, push". `projects create` puts the same
  `options` in `developmentDeploy` and sets `nextCommand` to null. A
  `FREE_DEVELOPMENT_LIMIT` refusal from `push` no longer names
  `billing publish` as the command to run (`error.action` is empty,
  `details.usageBilling.options` lists the choices). A paid command is never
  the default next step.
- `projects show` takes `--project <id>` like other commands (the argument
  still works; the folder's link is the default).

Removed

- The `repobot` bin name. It collided with the old `@repobot/cli` global
  install (`EEXIST .../bin/repobot`); the command is `spaceboy`.

## 0.11.2 (2026-12-14)

Changed

- Package metadata for agents.

## 0.11.1 (2026-12-11)

Fixed

- `environments`/`envs` lists every environment's GraphQL and Auth lines (`-` when no backend is deployed yet) and says on stderr when an address could not be read, instead of silently leaving it null.

Added

- `app token create|list|revoke` manages personal access tokens (`sbat_...`)
  on the deployed development app, for scripts, bots and desktop tools
  (`--name`, `--days`, `--read-only`, `--persona`, `--operator`; `--json`).
  It calls the app's own `createAccessToken`, `accessTokens` and
  `revokeAccessToken` as the kept `app signin` user or a test persona, and
  prints the secret once. Development only.
- `platforms enable|disable ios|android [--project <id>]` turns a phone
  platform on or off for a project (the same switch as Project Settings >
  Platforms; it edits `platforms` in `repobot.deploy.json` and commits it, so
  there is no hand-editing). It prints the credentials to connect and the
  first priced build to run; `--json` gives `projectId`, `platform`, `enabled`,
  `platforms` and `next`. Nothing is built or charged.
- Where a native app talks to: `environments list --json` gives each
  environment's `siteUrl`, `graphqlUrl` and `authUrl` (the table is followed by
  the GraphQL and Auth addresses), and the end of `push` and `deploy` prints an
  `Auth:` line next to `GraphQL:` (`endpoints.authUrl` with `--json`). The CLI
  reference and the project's AGENTS.md now say how a native client signs in
  (emailed code, refresh, Bearer header) with a Swift example.
- `start` and `projects create` warn right after the project exists when its
  first development deploy would be refused (the free development limit above
  all), with the message and next command `push` would give; `--json` adds a
  `developmentDeploy` object (`admitted: false`, `code`, `message`,
  `nextCommand`). The project is still created.
- `--org <name|id>` on `start`, `projects create` and `projects list`: an alias
  for `SPACEBOY_ACCOUNT` for that one command.

Changed

- `projects create` now defaults to the full-stack starter, like `start` (it
  used to create the blank client-only starter, so an agent that followed the
  guide got a project with no backend). `--template blank` asks for the blank
  one.
- The full-stack starter now declares `STORAGE`, so uploads work on its first
  deploy (it used to need `STORAGE` added to `repobot.deploy.json` by hand).

Fixed

- `billing show` reported "Free development environment: available" while
  `push` refused with `FREE_DEVELOPMENT_LIMIT`, because it counted only the
  organization's slot. It now reports the check `push` makes (the
  organization's slot and the per-person cap across organizations), names who
  holds each slot, and lists your free environments in other organizations
  (`freeDevelopmentAvailable`, `freeDevelopmentInOtherOrganizations` with
  `--json`).
- Every `--json` output of `db tables` is now covered by a test that parses
  stdout whole: the starter-tables note goes to stderr.
- `billing show` no longer says granted credit is available for iOS and
  Android app builds: it shows the paid-in amount builds can use (`usage.
  buildCreditsUsd` with `--json`) and lists granted credit separately, with
  what it can be used for. Against an older server it says only that paid-in
  credit pays for builds.
- A build refused for credits (`BUILD_CREDITS_REQUIRED`, also
  `BUILD_CONCURRENCY` and `BUILD_CAPACITY`) now keeps its code and exit 4 in
  both human and `--json` output, with `details.usageBilling` (`neededUsd`,
  `availableUsd`, `nextCommand`, for example `spaceboy topup 10`). It used to
  come out as a generic `RESOURCE_EXHAUSTED` with exit 1 and a balance that
  counted credit builds cannot use.

## 0.11.0 (2026-12-09)

Added

- Terminal artwork for people at a terminal. A bare `spaceboy` shows the
  rocket mark at double size on a starfield above the same quickstart. The
  first successful production publish of a project (per machine, remembered
  in a small marker under `~/.spaceboy/published/`) plays a short launch
  (about 1.7 s, any key skips it) that ends on the same facts the command
  prints, with the live URL. Piped output, `--json`, CI, coding agents
  (`CLAUDECODE`, `CURSOR_AGENT`, `CODEX_SANDBOX`, `GEMINI_CLI`, `AI_AGENT`
  and others), `TERM=dumb` and terminals narrower than the art get exactly
  the output they got before. `NO_COLOR` prints the final frame in plain
  characters and `SPACEBOY_NO_MOTION=1` prints it without the motion.
  `SPACEBOY_DEMO_ART=launch spaceboy` plays the launch for a look.
- Actions that destroy production data wait for a person when the CLI runs
  them with its key (or an agent does): `undeploy` and `projects delete` of
  production, `secrets delete`/`unset` reaching production, `secrets set`
  replacing a value production uses, `domains remove` of a production domain,
  removing a production email sender domain, `mail domains remove`, revoking
  another API key, and `orgs members remove`. The command prints one approval
  link (with `--json` or off a terminal also a `{"event":"person_approval",
  "state":"WAITING_FOR_PERSON",...}` line on stderr), waits up to 10 minutes,
  and carries on by itself once an owner or admin approves. Declined or
  expired: exit 7 (`PERSON_APPROVAL_DENIED` / `PERSON_APPROVAL_EXPIRED`),
  nothing changed. Older CLIs are refused and told to install the latest.
- `db query` on production, run with the CLI's key: without `--write` the
  statement runs read-only (Postgres refuses any write in it, one statement
  per query). With `--write`, one INSERT, or one UPDATE/DELETE with a WHERE,
  naming only built-in functions, runs without a person in a transaction
  that Postgres counts before commit across every table: cascades, triggers
  and anything a function or trigger it reaches does are included. It is
  rolled back and a person is asked, with the counts per table, when it would
  change many rows or empty, drop or alter a table through a trigger; the
  CLI's key also has a rolling write allowance, after which a person approves
  SQL there.
  Counted writes wait at most 2 seconds for a lock. Anything else (DROP,
  TRUNCATE, ALTER, MERGE, COPY, GRANT, DO, CALL, CTE writes, several
  statements) needs a person; the approval page lists each statement with
  its kind, destructive ones marked. Statements over 20,000 characters are refused rather than shown
  cut. Development databases are unchanged.
- `push` checks what it can know before it writes anything, so a refused
  push leaves the hosted repository untouched (no commit, no pull request,
  no merge). It asks the server whether the deploy after the merge would be
  admitted (the free development environment, deploy minutes, deploy rate
  limits, a paused organization; read only, nothing claimed or charged), and
  runs the project's `npm run check` when `package.json` has one, refusing
  with the first errors (`error.code` `CHECK_FAILED`, `error.details.errors`;
  `--no-check` skips it). The check runs without the CLI's `SPACEBOY_*` /
  `REPOBOT_*` variables, its output is redacted of the CLI's key, it may run
  `--check-timeout` seconds (default 120; then `CHECK_TIMEOUT`), it is
  skipped (and said so) when the folder has uncommitted changes, and when
  npm cannot run the push goes on with a warning.
- `FREE_DEVELOPMENT_LIMIT` names the project holding the organization's free
  development environment (by name only to callers who can see it) and gives
  the options safest first: publish this project (`error.action`: `spaceboy
  billing publish --project <id>`, which states the price, also in
  `amountUsd`, and deploys nothing), then push again; or undeploy the other
  project's development environment, said plainly to delete its data.
  `--force` is no longer the suggested next command.
- `push --no-wait`: returns once the deploy is requested, with
  `{"status":"DEPLOY_REQUESTED","deployId":...}`; `spaceboy deploys wait
  <deployId>` follows it (exit 0 only on SUCCEEDED). `deploys list`,
  `deploys show <id>`, `reviews list` and `builds list <platform>` work like
  the bare commands.
- Pushing a commit that the latest push already merged (after its deploy
  failed, say) opens no second pull request while that merge is still the
  head of main: `push` says the commit is on main and deploys it again
  (`--json`: `alreadyMerged: true`). If main has moved since, it pushes as
  usual.
- Exit code 8: a wait for a deploy ended without its outcome
  (`DEPLOY_WAIT_TIMEOUT`, `DEPLOY_STATUS_UNKNOWN`; the deploy carries on).
  These exited 1 before, like a failed deploy. `push --json` always carries
  `deployId`, waited or not.
- `push` counts informational preflight notes in one line (how many, none
  blocking, the most frequent kinds); `--verbose` lists them, and with
  `--json` puts the full report in `adoption`.
- `db tables` lists your app's own tables by default (the starter's tables,
  read from the checkout's recorded starter migrations, are hidden and
  counted); `--all` lists every table.
- `start` and `init` print a progress line while the new project's repository
  is being made (none with `--json`).
- `app request`: when the app does not answer as an API, the message says
  what each attempt got (for example `HTTP 401 with a non-GraphQL page`) and
  what fits it, instead of assuming a new deploy.

## 0.10.0 (2026-12-09)

Added

- Leave with your data. `spaceboy db export` downloads an environment's whole
  database (schema and data, one consistent snapshot) as a `.sql.gz` file
  that `psql` restores into any Postgres. `spaceboy storage files` lists the
  environment's uploaded files and `spaceboy storage export` downloads them
  all into a folder (run it again to resume; checksums are verified).
  `spaceboy repo clone [--mirror]` clones the project's repository with its
  full history. Production data needs the organisation owner and an explicit
  `--target production`; the command prints what it will export and how big
  before it starts.
- `spaceboy build --confirm-charge <usd>`: where phone builds are charged per
  minute of runner time (organizations billed per published project, once
  Spaceboy turns them on), the per-minute price stated back. Without it the
  command exits 4 with `CHARGE_CONFIRMATION_REQUIRED`, the price and the full
  command, and starts nothing.
- `spaceboy build-logs ios|android`: a build's log (the latest build of the
  project, or `--build <id>`), with known credential patterns and the build's
  stored secrets masked; what your own code prints in another form is not.

## 0.9.0 (2026-12-05)

Added

- `push` remembers secret-shaped warnings you have already acknowledged. A
  later push whose warnings are all ones you accepted before continues and
  says how many and in which files. The memory lives in
  `~/.spaceboy/acknowledged/<project>.json`, outside the project, and is never
  sent to the server. New, changed or repeated findings still stop the push;
  `--json` carries `acknowledgedFromMemory`.
- `spaceboy deploys --log --raw` prints the build log's bytes untouched.
- `spaceboy connections list | attach | detach | check | revoke | audit`:
  see and use the third-party connections a person has authorised in the
  console, from the terminal.
- `spaceboy integrations elevenlabs connect|status|disconnect`: bring your
  own ElevenLabs key. The key comes from `--key-file`, stdin or a hidden
  prompt and is never printed; AI apps use it from their next deploy.
- `spaceboy integrations stripe connect --development`: connect a Stripe
  test-mode key for development deploys only, so development runs real Stripe
  test checkout. Live keys are refused; production never uses this key.
- `spaceboy integrations signin <method> connect|status|disconnect` (google,
  apple, github, facebook, discord, x, linkedin): connect the OAuth client
  behind an app's "Continue with ..." button. Production deploys of an app
  that lists such a method are refused until its credentials are connected;
  the refusal names this command. Development deploys are not affected.
  `disconnect` says plainly that deployed apps keep using the client until
  they are redeployed (`--json`: `takesEffect: "next_deploy"`), and that
  stopping it now means deleting or rotating it at the provider.
- `spaceboy orgs members list|invite <email>|remove <email>`: the console's
  Team page from the CLI (`--org`, `--json`).
- `spaceboy environments keep-warm <environment>`: show or set always-on for
  a production environment (`--functions`, `--off`, `--confirm-charge`). It
  shows the price first and charges only the amount you confirm.
- `spaceboy kernel upgrade --plan` (same as `--dry-run`): lists every starter
  file the upgrade would touch (applies on its own, merges cleanly, conflicts,
  already current), the contract bump, and project edits the kernel keeps
  changing.
- `spaceboy kernel upgrade` now moves a project's kernel forward in place:
  push the merged tree and the project's starter baseline moves with it.
  `kernel status` and `projects show` print `starter: v13, ...`.
- `spaceboy kernel status` (project id now optional) and `projects show` say
  early when a project is behind the kernel a new project requires, and `push`
  prints the warning in full.
- `spaceboy deploys --deploy <id>` shows where time went inside each stage,
  with sub-steps (for example `CLONING: launch:machine-start 41.2s, clone
  2.1s`); `--json` adds `stageTimings[].steps`. It also says when only part
  of the backend rebuilt (`partial-backend`, `config-only`,
  `no-backend-change`) and shows why a deploy is waiting.
- `spaceboy mail test-inbox --show html|text` prints the rendered email.
- `spaceboy mail status` and `mail quota` explain sending limits, how to
  raise them, and when they reset.
- `spaceboy logs --severity info` also shows ordinary lines.
- `orgs create --no-default` keeps your current default organization.
- `projects adoption cancel` accepts `--project`; with no id it cancels the
  project's pending adoption.

Changed

- A failed deploy shows its reason first, and the build's own output lines are
  marked with "| " so they are easy to tell from the platform's explanation.
- The server now requests the deploy as soon as your push merges. A `push`
  killed part-way no longer leaves the merge without a deploy, and pushing
  again attaches to the deploy already running instead of starting a second
  one.
- `push` stops before uploading when you have uncommitted changes (exit 1,
  `UNCOMMITTED_CHANGES`, listing the files). Pass `--allow-dirty` (or
  `--yes`) to continue.
- `push` supersedes your own earlier adoption that merged nothing and says so;
  someone else's still stops the push with the exact cancel command.
- `push` lists changed trusted kernel files (workflows, `.gitleaks.toml`,
  kernel contract capabilities) in its warning summary.
- Production deploy refusals name the failing jobs and steps. `init` prints
  the next steps for the checkout it made.
- Refusing a Stripe test key for production now points to
  `integrations stripe connect --development`.
- `kernel.contract_version_unsupported` states the size of the upgrade and
  names `kernel upgrade --plan`.

Fixed

- `deploys --log` on a terminal no longer prints terminal control sequences
  from the build output. Piped output and `--raw` are unchanged.
- `push`, `deploy` and adoption waits no longer hang on a stalled
  connection. Every API call has a timeout (120 s; status reads 5 s), so a
  finished deploy shows within about 10 s. A bad status read is retried for
  up to 15 minutes, then the command stops with the adoption id and how to
  check it. An upload with no progress for 60 s is retried, then the command
  exits 1 saying nothing was merged and how to cancel the adoption. If the
  deploy request gets no answer after a merge, `push` says the code is merged
  and how to check.
- `kernel upgrade` works with real kernel stamps (`rt-` plus 20 hex); the
  server used to reject all of them. An unrecognised stamp is reported as a
  platform fault with a reference.
- `logs` prints a note for entries without a message instead of an empty line.

## 0.8.0 (2026-12-01)


Secrets (friction log 54; key handoffs). The API now expects 0.8.0
(`x-repobot-min-cli-version`): older CLIs are refused, with an upgrade
message, when they would replace a name that holds per-environment values.

- Deploy stage times (friction log 59): a finished `deploy`, `push` and
  `deploys --deploy` print how long each stage took ("Stage times: CLONING
  1m26s, ..., DEPLOYING_BACKEND 6m43s; total 9m47s"), and
  `deploys --deploy --json` adds `stageTimings`. The DEPLOYING_BACKEND
  progress line no longer promises "1 to 2" minutes: it says 2 to 8.
- Deploy notices: `deploy`, `push` and `secrets set --deploy` print a
  deploy's warnings after the result (code, what is wrong, `Fix:` command,
  `Docs:` link), and `--json` adds them as `notices`. The first is
  `SIGN_IN_MAIL_KERNEL_TOO_OLD`. An API without notices gives none.
- A secret applies on the next *successful* deploy, even one with no code
  change; a deploy whose secrets cannot be prepared now fails instead of
  shipping the old ones.
- Values arrive byte for byte: JSON, `#`, `=`, `$`, backslashes, quotes and
  multi-line PEM keys. No base64 workaround is needed. Leading and trailing
  whitespace is trimmed (a pasted trailing space or line break breaks most
  keys); `--no-trim` keeps it. `secrets set` refuses, before sending, what
  cannot be carried (NUL, over 8192 characters, empty).
- `secrets set NAME --environment development` sets every development
  environment (yours, teammates', ones created later); `production` the
  same for production; an environment id sets one environment only; `all`
  sets one value everywhere. Each environment takes its own value, then its
  class's, then `all`. Without `--environment`: `all` once the project is
  published, before that development only.
- `secrets list` shows each environment: set or not, where the value comes
  from, a fingerprint (a keyed hash; owners and admins only) and when it
  changed. `secrets unset NAME [--environment ...]`, `secrets doctor`
  (declared in env.manifest.json but missing; same or different values;
  production's credential reaching development; values to re-set).
- `secrets set` prints what changed per environment and whether a redeploy
  is needed; `--deploy` does it. The value comes from stdin, or a hidden
  prompt on a terminal that keeps a pasted multi-line value whole (finish
  it with Ctrl-D).
- Development secrets no longer need a published project; production ones
  still do (refusal code `NOT_PUBLISHED` with the price and the command).
- `spaceboy environments list` (`envs`): ids, names, targets, URLs, status.
  `--environment development|production` works wherever an environment id
  is taken.
- Deploy waits ride out API outages (friction log 60): a status read that
  fails with a network error, HTTP 5xx/429 or a non-JSON gateway page is
  retried with backoff for the rest of `--timeout` instead of ending
  `push`/`deploy` with exit 1 while the deploy carries on. The exit code and
  `--json` result are the deploy's own outcome. A wait that ends without one
  gives `error.code` `DEPLOY_WAIT_TIMEOUT` or `DEPLOY_STATUS_UNKNOWN` and, as
  `error.action`, `spaceboy deploys --deploy <id> --wait`: the new way to
  resume waiting on a deploy (exit 0 only on `SUCCEEDED`). Network and 5xx
  failures now carry `error.code` `API_UNAVAILABLE`.

### Payments and publishing

- `deploy --target production` of a project nothing pays for prints the
  one card link for a person (project, organisation, price, renewal),
  waits until the payment provider confirms it (a heartbeat at least every
  30 s; `--payment-timeout`, default 30 min) and continues the deploy by
  itself, ending with a receipt line and the live URL. `--no-wait-for-payment`
  exits 4 instead (`PAYMENT_REQUIRED`, link in `error.action`). This applies
  to organisations on the earlier plans too.
- `spaceboy billing wait --project <id>` re-attaches to a pending payment
  (the same link); `billing publish` only pays and names the deploy command
  to run next.
- With a card on file there is no link: the deploy exits 4
  (`CHARGE_CONFIRMATION_REQUIRED`) with the complete command including
  `--confirm-charge <price>`. Nothing is charged to a card on file without
  that confirmation; a confirmed charge prints a receipt line.
- Exit codes: `4` payment, permission or plan refusal (with `code`,
  `amountUsd`, `nextCommand`, `url`); `5` paused by the platform
  (`CUSTOMER_CODE_PAUSED`: new deploys, builds and workspaces are
  temporarily paused for the organisation); `6` timed out waiting for a
  payment (nothing charged or deployed; re-attach with `billing wait`).
  Refusal format: docs/billing-refusals.md.
- Development deploys are free for every app (sign-in and database
  included) within the organisation's free development limits; a refusal
  names the limit it hit.

### Deploys

- A deploy to an environment that is already deploying queues behind the
  running one (bounded wait, visible position) instead of silently
  following a deploy of an older commit.
- A failed deploy shows its stage, class and reason, and the command for
  its log; `deploys` shows what created each deploy (`trigger`) and whether
  the backend was deployed or skipped as unchanged (with the commit
  serving it). `push` says when production deploys automatically (only
  when `repobot.deploy.json` sets `"autoDeployProduction": true`).

### Test personas and `app verify`

These were listed under 0.7.0 by mistake; the published 0.7.0 does not
have them.

- `spaceboy app verify [--env dev|prod] [--file <path>] [--step <text>]`
  runs the smoke steps in the project's `spaceboy.verify.json` against the
  deployed app: PASS/FAIL per step, a `--json` report, exit 0 all passed, 1
  a step failed, 2 the file is invalid. Signed-in steps run as test personas
  declared in the same file. On production only the steps with no sign-in
  that are not mutations run; the rest are reported as skipped.
- `app signin --persona <name>` and `app request --persona <name>`: a
  15-minute TEST session for a declared persona
  (`<persona>@<deploy-slug>.dev.spaceboy.test`), with its roles, which the
  app maps to a member in its persona seed. Development only. The platform
  no longer mints a session for any address outside the reserved test
  domain, so `app signin --email` without `--send-code`/`--code` now
  refuses a real address.
- Personas are the ones the committed `spaceboy.verify.json` declares (the
  platform records them at each deploy and signs exactly their roles); a
  persona with the `operator` role needs an organisation owner or admin.
  `app personas reset` deletes persona users on development;
  `app test-sessions disable|enable` (owners and admins) stops or resumes
  minting.
- `app verify` takes production rules from the environment's real mode, not
  `--env`; classifies GraphQL steps with the GraphQL parser (only a single
  query runs on production); never follows redirects or leaves the app's
  hosts; and never prints values the app returned.

### Compatibility

- Needs the platform release that carries these APIs. Against an older
  API, the new secrets, payment-wait and deploy-queue commands fail with
  an unknown-field error; publish this version only after the platform
  release is live.
- Older CLIs keep working against the new API: they print a one-time
  upgrade note (the API advertises 0.8.0) and are refused only when they
  would replace a secret that holds per-environment values.

## 0.7.0 (2026-11-28)

Fixes from building products on Spaceboy (friction log entries 3, 4, 5, 11).

- The bare `spaceboy` banner is in the site's style: the pixel rocket and
  the lowercase name, the tagline, and quickstart commands behind a lime `$`
  (no gradient, no emoji). The success tick is lime and the failure cross is
  bold in the terminal's own colour; help titles are bold. Colour still only
  on an interactive terminal without `NO_COLOR`.
- `spaceboy kernel upgrade [--dry-run] [--base <commit>] [--allow-delete <path...>] [--branch <name>]`:
  brings a checkout onto the starter its project requires (the fix for a
  push refused with `kernel.contract_version_unsupported`). It downloads the
  project's starter and merges it on a new branch, with the starter you
  began from as the base. A base is used on its own only when verifiable:
  `spaceboy init` (into an empty folder) and each upgrade record their
  starter tree, and the commit must still be exactly that tree (a squashed
  or rebased upgrade is not trusted). Otherwise `--base` is required and
  each deletion needs `--allow-delete <path>`. Never with uncommitted
  changes, never forced, no git hooks, never over an untracked or ignored
  file or inside a nested repository; `--dry-run` writes nothing, `.git`
  included. Conflicts are listed file by file with guidance, and the
  project's check scripts are printed. `push` and `projects adopt` name the
  exact command (and return it as `error.action`) when the preflight
  refuses an older contract.
- `push` lists each possible secret the preflight found as
  `path:line  rule  excerpt`, the value redacted (none of it under 20
  characters; at most the first 4 and last 2 above). The preflight no
  longer flags a UUID or short readable slug under `Idempotency-Key`, or a
  value that is wholly a placeholder (`your_api_key_here`, `xxxx`,
  `sk_test_...`, `changeme`); provider keys, provider-prefixed idempotency
  values and high-entropy values under secret-like names are still caught,
  in docs files too.
- `deploy` says in the first line of its help that it redeploys what is
  already hosted, and `push` that it ships new commits. Run from a linked
  checkout, `deploy` warns (stderr, and `unshippedLocalWork` in `--json`)
  when the folder has commits since the last push or uncommitted changes,
  with the `push` command that ships them; it never blocks the deploy.
- `spaceboy integrations stripe connect|status|disconnect`: connect a
  Stripe secret key from the CLI (stdin or a hidden prompt only, never an
  argument, never echoed), see which key production uses, remove one.
  Replacing the key production uses asks first (`--replace` without a
  terminal) and says live deployments keep the old key until their next
  deploy; a test-mode key is refused unless
  `--allow-test-key-in-production`.
  The production refusal for a payments app without a key now names the
  project's Connections page and this command (it pointed at an
  organization page that no longer has Stripe). `push` shows the
  preflight's note when the project declares `PAYMENTS`, and
  `billing publish` says before buying that production will need a key.
- `secrets`, `secrets set`, `domains` and `domains add` say in their help
  that they need a published project. Their refusal in an organization with
  none names the project and the exact `spaceboy billing publish --project
  <id>` command (also `error.action`); the quickstart says so up front.

## 0.6.0 (2026-11-26)

Spaceboy Mail.

- `spaceboy mail` manages an environment's email through the platform mail
  gateway: `status`, `quota`, `mode [held|redirect|live]` (live needs
  `--confirm "send live mail"`), `send` (a test message; exit 1 when refused
  or failed), `log` / `tail` (`--follow` polls every 5 s; NDJSON with
  `--json`), `show`, `suppressions list|add|remove` (`--project` for an
  entry that applies to one project; organization-wide entries take an owner
  or admin), `rotate-token` (owner or admin: the old MAIL_TOKEN is refused at
  once, redeploy to install the new one), and `domains
  list|add|check|status|bind|unbind|remove` (`verify` aliases `check`;
  `check --wait` polls until ACTIVE). `status` and `quota` count recipients
  (to, cc and bcc), first-time recipients, and received mail against its own
  limit. Sign-in mail always shows a redacted body. Received mail is printed
  with control characters stripped and an untrusted-input notice; `--json` is
  unaltered.

Cold-start usability fixes (a fresh agent, the website only).

- The CLI says which backend it talks to when it is not production: a line
  at the top of `whoami` (and `environment`/`apiUrl` in `--json`), and at
  the top of `start` and `push` output, for example
  `Spaceboy (development): api.dev.spaceboy.ai`. Dashboard deep links and
  the quickstart URL follow the same environment.
- `logs --since` accepts ordinary durations (`15m`, `1h`, `6h`, `2d`, `1w`,
  up to `30d`), mapping to the window the API serves and filtering the rest
  client-side. The error now lists valid values and suggests the nearest.
- `deploy`/`push` print a time expectation when the first backend deploy
  starts (`DEPLOYING_BACKEND`, ~5 minutes) and a heartbeat line each minute
  while a stage is slow, instead of going silent.
- `push` output puts the result last and marked in text mode (`Result:`,
  `URL:`) and first in `--json` (`status`, `url`); preflight INFO findings
  (e.g. "possible secret" in untouched starter files) are counted, not
  listed. Checks-on-main are mentioned only when a CI run has a verdict.
- `app request` retries for ~1 minute while a fresh deploy's endpoint is
  not reachable yet (one clear line) instead of surfacing a raw 401, and
  explains a "no authenticated application user" result with the sign-in
  that fixes it.
- `app signin --email <you> --send-code` then `--code <code>` signs in
  through the deployed app's own sign-in for a real application user; the
  session is kept privately and refreshed for later `app request` calls.
  `app signout` forgets it; `app request --test-identity` forces the old
  synthetic identity.

## Unreleased

- `spaceboy --help` no longer lists the commands of Spaceboy's earlier
  product (`setup`, `agent`, `task`, `tasks`, `plan`, `session`, `preview`,
  `theme`, `ask`, `confirm`, `actions`, `runs`, `integrations`). They still
  run, with a one-line notice on stderr; `--json --version` still lists them.
- The bare `spaceboy` banner and `orgs create` point at `spaceboy start`,
  not `setup start` or `agent message`.
- `deploy --target production` says up front when the checks on main are
  red (with the run URL). A refused production deploy (`CI_RED`) exits 1
  at once with the commit, run URL and failing jobs as `error.details` and
  `spaceboy cicd --project <id>` as `error.action`.
- `push` ends with the state of the checks on main (`checks` in `--json`).

## 0.5.0 (2026-11-25)

The first release after 0.3.1 on npm; it includes everything listed under
0.4.0, which was never published. The API's minimum stays 0.4.0.

### New

- `spaceboy start [--name] [--dir] [--template full-stack]`: from
  installed to ready in one command (log in if needed, create an
  organization if there is none, create a project, download it into a new
  folder, print the next step). Never prompts; without a terminal a needed
  login exits 3 with the approval link, and the rerun resumes that login.
  Re-running in a folder it set up creates nothing.
- `--template full-stack` (on `start` and `projects create`) names the
  full-stack starter (key `repobot-auth`).
- `spaceboy --version --json`: the version and the list of commands.
- An unknown command exits 2 with a clear message, even with `--help`
  after it (0.4.0 printed the root help and exited 0).
- `init` waits for a just-created project's repository (up to about three
  minutes) instead of refusing with "not ready yet".
- `spaceboy init --project <id>`: download the project's code (its
  full-stack starter) into an empty folder as a git checkout linked to the
  project (`.spaceboy/project.json`, kept out of git).
- `spaceboy push`: preflight, commit and pull request, merge into main and
  deploy to development in one command, then print the app, GraphQL and
  function URLs. Stops before merging on blocking problems or unacknowledged
  warnings (`--acknowledge <digest>`); `--no-deploy` stops after the merge.
- `spaceboy projects delete <id> --yes`.

### Changed

- `spaceboy deploy` defaults to `--target development` (was production),
  and inside an `init` folder `--project` is optional.
- A succeeded `deploy` prints the GraphQL URL and the base URL of the
  environment's HTTP functions; `--json` adds them as `endpoints`.
- The `undeploy` warning no longer mentions a $10/month environment fee;
  no such fee is charged.
- Every project-scoped command takes its project from `--project`, else
  the folder's `spaceboy init` link, else exits 2 naming both (`build`,
  `builds`, `build-cancel`, `deploys`, `deploy-cancel`, `undeploy`,
  `reviews`, `domains add`, `cicd`, `theme`, `task`, `plan run`,
  `projects adopt` and `projects adoption list` required `--project`).
- `undeploy` requires `--target` (it defaulted to production);
  `deploy-cancel` defaults to development, like `deploy`.
- `push` that stops on preflight warnings cancels its own unconfirmed
  adoption, so the printed `spaceboy push --acknowledge <digest>` (which
  now repeats `--project`/`--source`/`--target`) works as printed, and
  ends with a one-line-per-kind summary of the warnings. A pending
  adoption left by an earlier run is named with the exact command that
  clears it, before anything is uploaded.
- `billing buy site|app` takes `--project` (default: the init link): the
  API sells slots per project and refused every checkout without one.
  `--wait` watches the project until it is covered. A deploy's paywall
  error now prints `spaceboy billing buy app --project <id> --wait`.

## 0.4.0 (never published)

The Spaceboy API has expected at least this version since 2026-08-29.

### New

- `spaceboy secrets list | set | delete`: custom secrets for a project's
  deployed environments. Values are write-only and can be piped on stdin.
- `spaceboy logs`: runtime WARNING and ERROR entries of a deployed
  environment's functions, by `--project`/`--target` or `--environment`,
  with `--since 24h|7d|30d`, `--severity` and `--search`.
- `spaceboy db tables | migrations | query`: a deployed environment's
  Postgres schema, applied migrations, and one SQL statement at a time
  (`--write` for statements that change data).
- `spaceboy projects adopt` and `projects adoption show | confirm | accept |
  reject | cancel | list`: bring a starter-shaped git checkout into a
  project as one commit plus a pull request, after a preflight report.
- `spaceboy domains add --function <export>` serves one HTTP function from
  a custom hostname; `--output <name>` serves an additional web output.
- `spaceboy actions write` (Spaceboy's workspace agent only).

### Changed

- Billing commands follow the offerings model: `billing buy site | app |
  business` and `topup`, with the $20/month app price.
- The stale-CLI warning names the exact version npm serves, or says that
  none newer is published, instead of always advising
  `npm install -g @spaceboy-ai/cli`.
- `projects adopt` retries the archive upload up to three times on network
  errors, timeouts, throttling and server errors.
- Paywall and quickstart wording matches what the platform charges, and
  today's publish refusal ("publishes as a Premium app", "This template is
  Premium") again carries `error.action` = `spaceboy billing buy app`.
- README rewritten for coding agents.

## 0.3.1

- First release published by the tag-triggered workflow, with npm
  provenance. Same code as 0.3.0.

## 0.3.0

- First release as `@spaceboy-ai/cli` with the `spaceboy` binary
  (`repobot` stays as an alias).
