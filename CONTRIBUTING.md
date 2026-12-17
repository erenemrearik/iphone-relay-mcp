# Contributing

Thanks for taking a look. Bug reports from real devices are the most useful thing you can
send: every Xcode release changes some `devicectl` output, and one developer with one iPhone
can't see them all.

## Set up

```bash
git clone https://github.com/erenemrearik/iphone-relay-mcp.git
cd iphone-relay-mcp
npm install
git config core.hooksPath .githooks
```

You need macOS, Xcode with its command line tools, and Node 22.18 or later for the tests
(the published package runs on Node 20 and later).

## Check your change

```bash
npm run typecheck && npm test && npm run build && npm run smoke
```

- `npm test` runs the unit tests with Node's built-in runner. Parsers are tested against real,
  sanitized Xcode output in `src/apple/__fixtures__/`.
- `npm run smoke` starts the built server over stdio and checks that it answers the MCP
  handshake and lists its tools.
- `npm run test:integration` runs the real pipeline (build, install, launch, screenshot)
  against a booted iOS Simulator. It takes about a minute on a cold build.

## Reporting a bug

Open an issue with the bug template. Please include:

- macOS, Xcode (`xcodebuild -version`) and iOS versions
- USB or Wi-Fi (`list_devices` shows it)
- the tool you called, its input and the text it returned

If the log trimmer or a parser handled some output badly, the raw output is the best
attachment. Remove names, UDIDs, team IDs and paths first; the fixtures in this repo show
how.

## Code rules

[CLAUDE.md](CLAUDE.md) has the full list. The ones that matter most:

- Nothing in `src/` writes to stdout. stdout carries the MCP protocol, so diagnostics go to
  stderr.
- Every external command goes through `src/utils/exec.ts`, with an argument array and no
  shell.
- Runtime dependencies stay at `@modelcontextprotocol/server` and `zod`.
- Tool output stays small: short text or one JPEG, never raw logs.

## Commits and pull requests

- [Conventional Commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `docs:`,
  `test:` and so on, imperative mood, subject under 72 characters, a short body saying why.
- One logical change per commit.
- The hooks in `.githooks/` check the format and reject AI attribution trailers.

Small pull requests get reviewed faster. For a larger change, open an issue first so we can
agree on the approach.

Releases are cut by the maintainer with a version tag; see [docs/releasing.md](docs/releasing.md).
