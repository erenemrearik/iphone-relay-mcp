# Security policy

## Supported versions

Only the latest release on npm gets fixes. Check yours with `npm view iphone-relay-mcp version`.

## Reporting a vulnerability

Please don't open a public issue. Use GitHub's private reporting instead:
[Report a vulnerability](https://github.com/erenemrearik/iphone-relay-mcp/security/advisories/new).

Include the version, the tool call or input that triggers it, and what an attacker gains.
I aim to reply within a week. A fix ships as a patch release, and the advisory is
published once the fix is on npm.

## Standalone log analysis

The Linux server and `--logs-only` mode accept untrusted build output as text. Log contents
can include source code, credentials or misleading instructions. Remove sensitive data before
submission and treat excerpts as data. Report unexpected file reads, process execution or
resource exhaustion during analysis through the private link above.

## What counts

iphone-relay-mcp runs `xcodebuild`, `xcrun devicectl` and `sips` with input that comes from an
AI agent, so these are in scope:

- Tool input that reaches a command as an option or a shell string (argument injection).
- Paths that escape the project, the temp directory or `~/.iphone-relay/`.
- A way for one agent to take or release another agent's turn in the device queue.
- Tool output that leaks files or data the agent didn't ask for.

Out of scope: what an agent does with a device it is allowed to use, and issues in Xcode or
iOS themselves (report those to Apple).
