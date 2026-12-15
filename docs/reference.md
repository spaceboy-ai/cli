# spaceboy

**Your agent builds it. Spaceboy runs it.**

```bash
curl -fsSL https://spaceboy.ai/install.sh | bash
```

Spaceboy builds and hosts native iPhone (SwiftUI), Android (Kotlin, Jetpack
Compose) and web apps on one backend, built and shipped by your coding agent
from this CLI.

**Use Spaceboy when** you want native iPhone and Android apps plus a web app
on one backend (Postgres, sign-in, email, files, jobs, payments, push) that an
agent creates and operates from the command line. Building is free.

**Don't use it when** you only need a static website, your team must
self-host, you want to extend an existing Supabase or Firebase project, or you
need a platform that is not supported yet (iPad, Mac, watch and other Apple
platforms are coming; today it is iPhone, Android and web). Live updates are
in preview in development and not yet available in production.

Spaceboy: the CLI for agents to build and host full-stack apps. Paste
one prompt into Claude Code, Codex or Cursor, and your agent builds an app
with sign-in and a database and puts it on a real URL. Free to build; $10 a
month per published project. [spaceboy.ai](https://spaceboy.ai)

From a terminal or a coding agent: sign-in, a Postgres database with
migrations, functions with public HTTPS endpoints, storage, mail, deploys,
logs and secrets. Every command is non-interactive, takes `--json`, and exits with a meaningful
code.

Docs for agents: <https://spaceboy.ai/llms.txt>.

## Start

```bash
spaceboy start --name notes
```

One command from installed to ready: it logs you in if needed (a person
approves once in a browser; sign-up included), creates an organization if
you have none, creates a project from the full-stack starter, downloads it
into `./notes`, and prints what to do next: read `AGENTS.md`, build the app
there, commit, then `spaceboy push`. It never asks a question. Without a
terminal (an agent), a needed login exits 3 with the approval link in
`error.action`; run the same command again after the person approves.
With `--json` it ends with one `{"projectId", "dir", "next"}` object.
Running it again in a folder it set up creates nothing.

Other ways to run the CLI (Node 20+):

```bash
npx -y @spaceboy-ai/cli@latest --version     # no install needed
npm install -g @spaceboy-ai/cli              # the `spaceboy` binary from npm
```

With npx, write `npx -y @spaceboy-ai/cli` where the examples write
`spaceboy`. `spaceboy --version --json` prints the version and the list of
commands, for scripts that check what a build supports.

## Sign in

```bash
spaceboy login --json
```

This prints a `verification` event with a URL and a short code. A person
opens the URL, signs in or signs up, and approves; the CLI then prints a
`logged_in` event and stores its own API key. An agent relays the URL to its
person and waits.

In CI, skip `login` and set `SPACEBOY_API_KEY` to an `rbk_...` key (created
on the dashboard's CLI page). `SPACEBOY_ACCOUNT` picks the organization and
`SPACEBOY_API_URL` the endpoint.

A brand-new user has no organization yet:

```bash
spaceboy whoami                          # "Organization: none" means create one
spaceboy orgs create --name "My Studio"
```

## Create, write, push

```bash
spaceboy projects create --name notes --template full-stack --json     # -> {"id":"prj_...", ...}
mkdir notes && cd notes
spaceboy init --project prj_...        # the project's code as a git checkout, linked to the project
# write the app; AGENTS.md says where the data model, migrations, API and pages go
git add -A && git commit -m "Notes"
spaceboy push                          # preflight → pull request → merge into main → deploy → URL
```

A project is a private repository holding Spaceboy's full-stack starter
(GraphQL API on Postgres, sign-in, React web app, iOS and Android apps); its
`repobot.deploy.json` decides what a deploy provisions. `full-stack` (the
full-stack starter; its template key is `repobot-auth`) declares sign-in
and a database; without `--template` the starter is a client-only site.
`spaceboy start` does these steps for you.

`push` uploads the last commit only (`git archive HEAD`, so ignored files
and `.env` files never leave the machine) and checks it before anything is
written: the same starter contract version; valid `repobot.deploy.json`,
`repobot.project.json` and `env.manifest.json`; the starter's design-system
files unchanged; no `node_modules`, `.env` or key files; no detectable
secrets. It stops before merging on a blocking problem, or on warnings you
have not acknowledged (`spaceboy push --acknowledge <digest>`). The
individual steps are `projects adopt`, `projects adoption confirm|accept`
and `deploy`.

Building, and deploying to one development environment, are free for every
app, sign-in and database included (within the organization's free
development limits: one environment, a 1 GB database, monthly free deploy
minutes; a refusal names the limit it hit); Spaceboy runs no hosted checks,
so run your tests with your own agent or CI before you publish. Publishing to
**production** is the paid step; `spaceboy billing show` says what the
organization pays for and its prices. When a payment is needed the deploy
prints the one card link for a person (project, organization, price,
renewal), waits until the payment provider confirms it (a heartbeat at least
every 30 s; `--payment-timeout`, default 30 min) and continues the deploy by
itself, ending with a receipt line and the live URL. `--no-wait-for-payment`
exits 4 instead (`PAYMENT_REQUIRED`, link in `error.action`); `spaceboy
billing wait --project <id>` re-attaches to a pending payment. With a card on
file there is no link: the deploy exits 4 (`CHARGE_CONFIRMATION_REQUIRED`)
with the complete command including `--confirm-charge <price>`. Nothing is
charged to a card on file without that confirmation. `spaceboy billing
publish` only pays and names the deploy command to run next. Refusal format:
<https://spaceboy.ai/docs>.

## Deploy and operate

Every project-scoped command resolves its project the same way: `--project`,
else the `spaceboy init` link of the current folder or a parent, else exit 2
naming both. So inside an `init` folder, `--project` is optional everywhere
(`deploy`, `deploys`, `deploy-cancel`, `undeploy`, `push`, `projects adopt`,
`projects adoption list`, `build`, `builds`, `build-cancel`, `domains add`,
`secrets`, `logs`, `db`, `app`, `cicd`, `theme`, `task`, `plan run`).
`undeploy` always needs an explicit `--target`.

```bash
# deploy REDEPLOYS what is already hosted (main). New commits ship with `spaceboy push`;
# deploy warns when this folder has commits or changes the hosted copy lacks.
spaceboy deploy                        # development (the default); prints App, GraphQL and Functions URLs
spaceboy deploy --target production
spaceboy deploys --project <id>        # history and statuses
spaceboy logs --since 1h                # 15m, 1h, 6h, 24h, 2d, 7d ... (default 24h)
spaceboy db tables
spaceboy db query "select count(*) from note"
spaceboy environments list                       # ids, targets, URLs, status
printf %s "$KEY" | spaceboy secrets set RESEND_API_KEY --environment development
printf %s "$LIVE" | spaceboy secrets set RESEND_API_KEY --environment production --deploy
spaceboy secrets list                             # per environment: set or not, fingerprint, updated
spaceboy secrets doctor                           # what env.manifest.json declares but is missing
spaceboy app request --query '{ __typename }'
spaceboy app verify                     # the smoke steps in spaceboy.verify.json, as its test personas
```

- `logs` shows WARNING and ERROR entries from the environment's functions
  (organization owners and admins). Info-level output and build logs are
  not available from the CLI.
- `db` reads the environment's Postgres with its own credentials:
  `tables`, `migrations` (the applied ledger) and `query` (10-second limit,
  500 rows; statements that change data need `--write`; every statement is
  audit-logged). Owners and admins only. Change the schema with
  migrations, not here.
- `secrets` values are write-only. Names are `UPPER_SNAKE_CASE`; platform
  prefixes (`VITE_`, `DB_`, `AUTH_`, `STRIPE_`, `GOOGLE_`, ...) are refused.
  A secret reaches running code on the environment's next successful deploy,
  even one with no code change (a changed secret always redeploys the
  functions). If the environment's secrets and settings cannot be prepared,
  the deploy fails (`runtime_env_refresh_failed`) instead of shipping the old
  ones. Deploy warnings (for example `SIGN_IN_MAIL_KERNEL_TOO_OLD`) print
  after the result and appear as `notices` in `--json`. Production secrets
  need a published project.
- `app verify` runs the smoke steps in the project's `spaceboy.verify.json`
  against the deployed app and exits non-zero when one fails; run it after
  every `push`. Signed-in steps run as **test personas** declared in the
  file: the platform mints a 15-minute test session for
  `<persona>@<deploy-slug>.dev.spaceboy.test` (a reserved address the app's
  real sign-in refuses), development only. `--env prod` runs only the steps
  with no sign-in that are a single query or a GET/HEAD (production is the
  environment's real mode, not the flag). Personas come from the committed
  file at the last deploy; an `operator` persona needs an organisation owner
  or admin. `app signin --persona <name>` and
  `app request --persona <name>` do the same for one call. Never read
  sign-in codes from the database or sign in as a real person's address.
- `app request` calls the deployed development app's GraphQL API
  (development only). It retries for ~1 minute while a fresh deploy's
  endpoint becomes reachable. `app signin --email <you> --send-code` then
  `--code <code>` signs in through the app's own emailed code for a mailbox
  you read. On development, `app signin --email rider@example.com
  --send-code` signs in as a test user in one step: mail to a reserved test
  address (example.com, .test …) is never sent, its code is kept in the
  environment's test inbox (`mail test-inbox`). Production refuses test
  addresses.
- `app token create --name "<what uses it>"` (`--read-only`, `--days`,
  `--persona`, `--operator`), `app token list` and `app token revoke <id>`
  manage personal access tokens on the deployed development app, as the user
  kept by `app signin --code` or a test persona. A token (`sbat_...`) runs as
  its user for scripts, bots and desktop tools; the secret is printed once. A
  test persona's token works only on development and lasts at most 7 days
  (1 for an operator persona). A read-write or longer-than-30-day token for
  the kept user needs an `app signin` within the last 10 minutes; production tokens are made
  in the app's Settings. Needs a starter with access tokens (the app's
  `docs/clients.md`).
- Mail modes (`mail mode`): `held` keeps everything in the log (on
  development sign-in codes too; production, held by default, still sends
  sign-in codes), `redirect` (development default) sends app mail to one
  member, `live` sends to recipients and needs a mail domain.

## Commands

| Command | What it does |
| --- | --- |
| `start` | Log in if needed, create an organization and a full-stack project, download it into a new folder, print the next step. `--platforms ios,android` turns the phone apps on in the checkout's `repobot.deploy.json` (committed; nothing built or charged) |
| `login` / `logout` / `whoami` | Browser-approved login (works before you have an account; `--token rbk_...` stores an existing key) |
| `orgs list` / `use` / `create` | Organizations |
| `projects list` / `show` / `create` / `delete` | Projects (`delete` needs `--yes`) |
| `init` | Download a project's code into an empty folder as a git checkout linked to the project |
| `push` | Ship new commits: preflight, pull request, merge into main and deploy the committed code, then print the URLs |
| `add table` / `job` / `endpoint` / `env` / `migration` | Wire a table, scheduled job, HTTP endpoint, environment variable or migration into the project exactly as its starter expects; prints the files changed and the next command, and is idempotent |
| `projects adopt`, `projects adoption show\|confirm\|accept\|reject\|cancel\|list` | The steps `push` runs, one at a time |
| `deploy` / `deploys` / `deploy-cancel` / `undeploy` | Redeploy what is already hosted (not your new commits: that is `push`) to development (default) or production, list deploys, cancel one, delete an environment |
| `logs` | Runtime warnings and errors of a deployed environment |
| `jobs run` / `jobs runs` | Run a deployed environment's scheduled job now and wait for its result; list past runs |
| `db tables` / `migrations` / `query` | A deployed environment's Postgres: schema, applied migrations, one SQL statement |
| `db export` / `storage files` / `storage export` / `repo clone` | Leave with your data: the whole database as a `.sql.gz` file `psql` restores anywhere, every uploaded file (resumable), the repository with its history (`--mirror`). Production needs the organization owner and `--target production` |
| `secrets list` / `set` / `unset` / `delete` / `doctor` | Custom secrets staged into deployed environments, byte for byte, one value per environment; development needs no publishing |
| `environments list` (`envs`) | A project's development and production environments: the ids `--environment` takes (`development` / `production` work too) |
| `app verify` / `app signin` / `app signout` / `app request` | Run the project's smoke steps against the deployed app; sign in to the development app as a declared test persona (or through the app's own emailed code), and run GraphQL against it |
| `domains list` / `add` / `check` / `remove` | Serve an environment from your own hostname |
| `mail status` / `quota` / `mode` / `send` / `log` / `tail` / `show` / `suppressions` / `rotate-token` / `domains` | Send and receive email through the platform mail gateway: mode, caps, test sends, the message log, token rotation, mail domains and their DNS records |
| `build ios\|android`, `builds`, `build-cancel` | TestFlight and signed-APK builds (needs the `IOS`/`ANDROID` capability; iOS needs a connected Apple account) |
| `platforms enable\|disable ios\|android` | Turn a phone platform on or off for a project (edits `platforms` in `repobot.deploy.json`; prints the credentials to connect and the first priced build; nothing is built or charged) |
| `integrations elevenlabs connect\|status\|disconnect` | Bring your own ElevenLabs key for speech (`--key-file`, piped on stdin or typed at a hidden prompt; never an argument, never printed); without one, AI apps use the platform's AI gateway on credits |
| `integrations stripe connect\|status\|disconnect` | Connect the Stripe secret key a payments app goes live with (piped on stdin or typed at a hidden prompt; never an argument, never printed), see which key a project's production deploys use, remove it. `connect --development` takes a test-mode key for development deploys only (real Stripe test checkout there; never used by production) |
| `integrations apple\|apple-push\|firebase-push connect\|status\|disconnect` | Connect the App Store Connect key (iOS builds) and the APNs / Firebase push keys from a file or stdin; never printed |
| `integrations signin google\|apple\|github\|facebook\|discord\|x\|linkedin connect\|status\|disconnect` | Connect the OAuth client behind an app's "Continue with ..." sign-in (secret or .p8 from a file or stdin; never printed). Every production deploy of an app whose `repobot.deploy.json` `authMethods` lists the method is refused until it is connected |
| `store init\|check` | The App Store / Google Play listing as files in `store/`, validated locally |
| `kernel upgrade` | Merge the starter the platform serves for the project now into your checkout on a new branch (`--plan` previews); pushing it moves the project's starter baseline forward (`Starter baseline moved v11 → v13`, or `Starter kernel moved rt-… → rt-… (contract v13)` within one contract) |
| `kernel status` / `refresh` | Compare a project's starter version with the latest, and refresh its design-system files on the platform |
| `cicd`, `reviews` | CI health, production code reviews |
| `billing`, `billing publish`, `billing capacity add\|remove\|auto`, `billing manage`, `billing resume`, `billing buy`, `topup` | What you pay, publishing, more room, card and invoices, resuming a subscription set to end, credits |

`spaceboy <command> --help` lists every option.

Commands from Spaceboy's earlier product, where its own agent wrote the code
in a hosted workspace (`setup`, `agent`, `task`, `tasks`, `plan`, `session`,
`preview`, `theme`, `ask`, `confirm`, `actions`, `runs`),
still run but are no longer listed in `--help`; each prints a notice on
stderr and may be removed in a later version.

## For agents and CI

- `--json` prints exactly one JSON value on stdout; progress goes to
  stderr. Streams (`login --json`, `setup events --follow --json`,
  `topup --wait --json`) print one JSON object per line.
- Failures under `--json` print `{"error": {"message", "exitCode", "code"?,
  "action"?}}`; `action` is `{"kind": "open_url" | "run_command", "value"}`
  when the CLI knows the remedy.
- Exit codes: `0` success, `1` failure, `2` usage, `3` authentication,
  `4` payment, permission or plan refusal (with `code`, `amountUsd`,
  `nextCommand`, `url`), `5` paused by the platform (apiCode
  `CUSTOMER_CODE_PAUSED`: new deploys, builds and workspaces are temporarily
  paused for the organisation; nothing is wrong with the project), `6` timed
  out waiting for a payment (nothing charged or deployed; the link stays
  valid until the time printed; re-attach with `spaceboy billing wait`).
- Long operations (`deploy`, `task --wait`, `agent message`) wait for a
  final state and log stage changes to stderr; `--no-wait` returns at once.
- Art is for people only: a bare `spaceboy` and a project's first production publish draw a little rocket on an interactive terminal; pipes, `--json`, CI and agents get plain text, `NO_COLOR` or `SPACEBOY_NO_MOTION=1` draw it still.
- When the API expects a newer CLI, the CLI says so once on stderr, naming
  the exact version npm has, or saying that none is published yet.

## Configuration

The login is stored in `~/.spaceboy/config.json`. If that file does not
exist, the CLI reads the legacy `~/.repobot/config.json`. Environment
variables override the file: `SPACEBOY_API_KEY`, `SPACEBOY_ACCOUNT`,
`SPACEBOY_API_URL`, `SPACEBOY_CONFIG_PATH` (the older `REPOBOT_*` names
still work).

`spaceboy start` sends one anonymous count to the API (the API adds one to
a daily total and stores nothing about you, your machine or your project).
Turn it off with `SPACEBOY_TELEMETRY=0` or `DO_NOT_TRACK=1`.

## Other ways in

The same API is available as GraphQL and as the
[`@spaceboy-ai/sdk`](https://www.npmjs.com/package/@spaceboy-ai/sdk) package.
Release notes: [CHANGELOG.md](../CHANGELOG.md).
