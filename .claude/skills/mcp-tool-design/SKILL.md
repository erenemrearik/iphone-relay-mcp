---
name: mcp-tool-design
description: Design low-token, agent-friendly MCP tools for iphone-relay-mcp. Use when adding or changing a tool, its zod input schema, its description, its output format or its error messages, or when a tool touches the shared device lock.
---

# MCP tool design

Every tool in this server is read by a language model on every turn, and every byte it
returns costs context. Design for the agent that has to act on the result.

## 1. Descriptions

- At most 3 sentences: what the tool does, when to call it, what it returns.
- Put parameter hints in each zod field's `.describe()`, not in the tool description.
- State defaults and units in the hint: `"Seconds to wait after launch before the screenshot
  (default 3, max 30)."`
- No marketing words. The agent needs facts, not adjectives.

Good:

```ts
description:
  "Build the scheme, install it on a connected iPhone, launch it and return a screenshot. " +
  "Waits in line if another agent is using the device. " +
  "Returns compiler errors only when the build fails."
```

## 2. Input schemas

- Every field has a type, bounds and a `.describe()`.
- Optional fields have explicit defaults (`.default(3)`), so the handler never guesses.
- Constrain strings that reach a command: `bundleId` matches
  `/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/`, `projectPath` ends in `.xcodeproj` or
  `.xcworkspace`, numbers have `.int().min().max()`.
- Validation errors are returned to the agent as text, not thrown as crashes.

## 3. Output

- Text first: a few short lines the agent can act on. Lead with the outcome.
  ```
  Deployed MyApp to "Emre's iPhone" (iOS 26.1, USB).
  Build 41.2s · install 3.1s · launch 0.8s · waited 3s
  ```
- At most one image per call, a JPEG no wider than 512 px.
- Lists are capped (for example 50 log lines, 20 errors) and say how many were left out:
  `... 112 more lines omitted`.
- Never return raw `xcodebuild` output, full JSON documents or file contents the agent did
  not ask for.

## 4. Errors

Map every known failure to one sentence that says what happened and what to do next. Keep
the raw detail in stderr logs, not in the tool result.

| Raw signal | Message to the agent |
| :--- | :--- |
| Device lock state reports locked | `Device locked. Unlock your iPhone and retry.` |
| No physical device in `devicectl list devices` | `No iPhone connected. Connect it by USB or pair it over Wi-Fi in Xcode, then retry.` |
| `xcodebuild` exit 65 with compiler errors | The trimmed error list from the log trimmer. |
| Code signing error in the build log | `Code signing failed: <reason>. Open the project in Xcode once, pick a team under Signing & Capabilities, then retry.` |
| Developer Mode disabled | `Developer Mode is off. Enable it in Settings > Privacy & Security > Developer Mode, then retry.` |
| Lock wait exceeded | `Device busy: <scheme> (pid <pid>) has held it for <n>s. <k> jobs ahead of you. Retry later or call queue_status.` |
| Command timeout | `<step> timed out after <n>s. <hint>` |

Set `isError: true` on the result for failures so clients can tell them apart.

## 5. Device lock discipline

Any tool that touches the device follows this shape, with no early return between
`acquire` and `try`:

```ts
const lock = await lockManager.acquire({ label: scheme });
try {
  // build, install, launch, capture
} finally {
  await lock.release();
}
```

- Release happens in `finally`, on success, build failure, thrown errors and timeouts.
- Read-only tools that do not touch the device (`queue_status`) never take the lock.
- Long steps report progress to stderr so a human watching the logs knows what is running.

## Checklist for a new tool

- [ ] Description is 3 sentences or fewer.
- [ ] Every input field has bounds and `.describe()`.
- [ ] Output is short text plus at most one small image.
- [ ] Every known failure has an actionable message and `isError: true`.
- [ ] Device-touching work is wrapped in `acquire` / `try` / `finally release`.
- [ ] Nothing is written to stdout.
- [ ] A test covers the output formatting and at least one error path.
