# Contributing

Thank you for helping make the Spaceboy CLI better.

## Issues

Issues are welcome: bugs, friction a coding agent ran into, and feature
requests. The templates ask for what we need to reproduce a problem: the
command, the CLI version (`spaceboy --version`), and the output with `--json`.
Remove API keys, secret values and personal data before you paste output.

## Pull requests

Pull requests for the CLI are welcome. To be upfront about how they land:
development happens in a private repository, and this repository is a copy of
the CLI's source that is replaced at each release. It carries no history of
its own and no commits are merged here directly.

When we accept a pull request, we apply the change in the private repository
(keeping you as the author of the commit where we can), close the pull
request with a note, and the change appears here with the next release.

Before you open one:

1. `npm ci && npm run build && npm test` passes.
2. Each change has a test. Tests run against a fake API and must not need a
   network connection or a Spaceboy account.
3. Output stays agent-friendly: `--json` prints one JSON value on stdout,
   progress goes to stderr, and no command waits for an answer on a prompt.

For larger changes, open an issue first so we can agree on the shape.

The hosted platform is not open source, so changes that need new server
behaviour may have to wait for the platform to support them.

## Licence

By contributing, you agree that your contribution is licensed under the MIT
licence in [LICENSE](LICENSE).
