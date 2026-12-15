# iphone-relay-mcp: rules for coding agents

An MCP server (stdio) that builds, installs, launches, screenshots and reads logs on a
**physical iPhone** for AI coding agents. Small surface, low token cost, zero native npm
dependencies. Read this file fully before changing anything.

## Project skills

Load these before working in the matching area:

- `.claude/skills/mcp-tool-design/SKILL.md`: adding or changing an MCP tool, its schema,
  description, output or error messages.
- `.claude/skills/apple-cli-wrapper/SKILL.md`: anything that calls `xcodebuild`,
  `xcrun devicectl` or `sips`, or parses their output.

## Language

Everything in this repository is English: code, comments, docs, commit messages, CLI output
and tool responses.

## TypeScript

- Strict mode is on (`strict`, `noImplicitAny`, `strictNullChecks`,
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). Never loosen `tsconfig.json`
  to make an error go away.
- ESM only. Relative imports use the `.ts` extension (`./exec.ts`); the compiler rewrites
  them to `.js` on emit (`rewriteRelativeImportExtensions`).
- Only erasable syntax (`erasableSyntaxOnly`): no `enum`, no `namespace`, no constructor
  parameter properties. Use `as const` objects and union types instead. This keeps tests
  runnable directly with `node --test` and no transpiler.
- No `any`. Parse external data (CLI JSON, lockfile contents, tool input) with `zod` or a
  narrow type guard before using it.
- Prefer immutable data: return new objects instead of mutating arguments.
- Files stay focused: aim for under 400 lines, functions under 50.

## stdio safety

- **Never write to stdout in `src/`.** No `console.log`, `console.info`, `console.table` or
  `process.stdout.write`. stdout carries the MCP JSON-RPC stream and any stray byte corrupts
  it. Diagnostics go to `console.error()` (stderr).
- Child processes must never inherit stdout. Always pipe their output.

## Running commands

- Every external command goes through `src/utils/exec.ts`, which uses `child_process.spawn`
  with an argument array and `shell: false`. Never use `exec`, `execSync`, template-string
  commands or `shell: true`. Tool input (paths, scheme names, bundle IDs) is untrusted.
- Every command has a timeout and a clear error on expiry.
- Validate tool input before it reaches a command: bundle IDs match a reverse-DNS pattern,
  project paths end in `.xcodeproj` or `.xcworkspace` and exist, a UDID matches a known
  connected device.
- Temporary files live under `os.tmpdir()` in an `iphone-relay-*` directory created with
  `fs.mkdtemp`, and are removed in a `finally` block.

## Device lock

- Any tool that touches the device acquires the lock from `src/queue/lockManager.ts` first
  and releases it in a `finally` block, on success, failure and timeout alike.
- Lock state lives in `~/.iphone-relay/`. Writes are atomic (write to a temp file, then
  `rename`).

## Tool output

- Return concise, structured text or one base64 JPEG image. Never raw build logs, full JSON
  dumps or megabyte-sized payloads.
- Errors tell the agent what to do next ("Unlock your iPhone and retry."), not just an exit
  code.

## Tests

- Tests sit next to the code as `*.test.ts` and run with `npm test` (`node --test`, Node's
  built-in runner; no test framework dependency).
- Parsers (log trimmer, device list) are tested against real captured fixtures in
  `__fixtures__/` folders. Lock manager tests cover stale-lock recovery and FIFO order.
- Run `npm run typecheck && npm test && npm run build` before every commit.

## Dependencies

Runtime dependencies are `@modelcontextprotocol/server` and `zod` only. Do not go back to
`@modelcontextprotocol/sdk`: its HTTP server stack (express, hono, cors, jose) adds about 90
packages that a stdio server never runs. Tests and the smoke script use
`@modelcontextprotocol/client` as a dev dependency. Do not add `sharp`,
native addons, Python, Ruby or anything that needs a postinstall step. Image work uses the
macOS built-in `sips`.

## Commits

- Conventional Commits: `feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`, `perf:`,
  `ci:`, optional scope (`feat(queue): ...`). Imperative mood, subject under 72 characters,
  a short body explaining *why* when the change is not obvious.
- One logical change per commit. Do not mix refactors into feature commits.
- **Keep history clean.** Skip automated tool trailers (`Co-Authored-By` bots,
  "Generated with ..." banners) in commit messages and code comments. Every commit should
  read as a concise technical change owned by the author. (Optional local check:
  `git config core.hooksPath .githooks`.)
