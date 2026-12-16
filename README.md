<img src="docs/rocket.svg" alt="The Spaceboy pixel rocket" width="48" height="52">

# Spaceboy CLI

**Same prompt box. Real apps.**

Your agent. Your code. Native apps. $10 a month.

Spaceboy builds and hosts native iPhone (SwiftUI), Android (Kotlin, Jetpack
Compose) and web apps on one backend: Postgres, sign-in, backend functions,
files, email, jobs, payments and push. Your coding agent (Claude Code, Codex,
Cursor) creates and runs it from this CLI.

## Quickstart

```bash
npx create-spaceboy-app    # 1. a project from the full-stack starter
                           # 2. describe the app to your agent; it writes the code
spaceboy push              # 3. commit, then ship it to a real URL
```

A person approves the login once in a browser. Building and one development
environment are free; a published project is $10 a month.

## Use it, or don't

**Use Spaceboy when** you want native iPhone and Android apps plus a web app
on one backend that an agent creates and operates from the command line.

**Don't use it when** you only need a static website; your team must
self-host; you need a platform that is not supported yet (iPad, Mac, watch and
other Apple platforms; today it is iPhone, Android and web); or you need an
existing Supabase or Firebase project extended. Live updates (clients told
when data changes) are in preview in development and not yet available in
production.

For agents: <https://spaceboy.ai/llms.txt> · Docs: <https://spaceboy.ai/docs>

It is built for an agent to drive. Every command runs without prompts, takes
`--json`, and exits with a meaningful code. When a command is refused, the
error names the next command to run.

**What is open source.** This repository is the CLI's source code, under the
MIT licence. The Spaceboy platform it talks to is a hosted commercial service
and is not open source ([terms](https://spaceboy.ai/legal/user-agreement)).
Building is free; a published project is $10 a month. The Spaceboy name and
pixel rocket mark are trademarks and are not covered by the licence.

## Install

```bash
curl -fsSL https://spaceboy.ai/install.sh | bash
```

Or with Node 20 or later:

```bash
npm install -g @spaceboy-ai/cli              # the `spaceboy` binary from npm
npx -y @spaceboy-ai/cli@latest --version     # no install needed
```

With npx, write `npx -y @spaceboy-ai/cli` where the examples write
`spaceboy`.

## Install the CLI directly

```bash
spaceboy start --name notes
```

One command from installed to ready: it logs you in if needed (a person
approves once in a browser; sign-up included), creates an organization if you
have none, creates a project from the full-stack starter, downloads it into
`./notes`, and prints what to do next. Then:

```bash
cd notes
# write the app; AGENTS.md says where the data model, migrations, API and pages go
git add -A && git commit -m "Notes"
spaceboy push        # preflight → pull request → merge into main → deploy → URL
```

Building and deploying to one development environment are free. Publishing
to production is the paid step; `spaceboy billing show` says what an
organization pays for.

## Documentation

- Docs: <https://spaceboy.ai/docs>
- Docs for agents: <https://spaceboy.ai/llms.txt>
- Every command and option: [docs/reference.md](docs/reference.md), and
  `spaceboy <command> --help`
- Release notes: [CHANGELOG.md](CHANGELOG.md)

## Built for agents

- `--json` prints exactly one JSON value on stdout; progress goes to stderr.
  Streams (for example `login --json`) print one JSON object per line.
- Failures under `--json` print `{"error": {"message", "exitCode", "code"?,
  "action"?}}`; `action` is `{"kind": "open_url" | "run_command", "value"}`
  when the CLI knows the remedy.
- Exit codes: `0` success, `1` failure, `2` usage, `3` authentication, `4`
  payment, permission or plan refusal, `5` paused by the platform, `6` timed
  out waiting for a payment, `7` a person did not approve an action that
  destroys production data, `8` a deploy wait ended without its outcome.
- No command asks a question. When a person must act (approve a login, pay),
  the CLI prints one link for them and either waits or exits with the exact
  command to run next.
- In CI, skip `login` and set `SPACEBOY_API_KEY`. `SPACEBOY_ACCOUNT` picks the
  organization and `SPACEBOY_API_URL` the endpoint. The login is stored in
  `~/.spaceboy/config.json`.

## Development

```bash
npm ci
npm run build        # compiles src/ to dist/
npm test             # vitest; every test runs against a fake API, offline
node dist/index.js --help
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how changes reach this repository,
and [SECURITY.md](SECURITY.md) to report a vulnerability.

## Licence

MIT. See [LICENSE](LICENSE).
