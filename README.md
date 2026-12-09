<div align="center">

# iphone-relay-mcp

**Stop choking your 8 GB Mac with iOS Simulators. Let your AI agents build, deploy, and visually verify directly on your physical iPhone.**

[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![macOS](https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white)](#prerequisites)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Native dependencies: 0](https://img.shields.io/badge/native%20deps-0-brightgreen)](#why-iphone-relay-mcp)

<!-- Demo: 15-second terminal + iPhone side-by-side recording goes here as docs/demo.gif -->

</div>

> **Status: pre-release.** All four tools work and are tested end to end on a physical iPhone
> 17 Pro (iOS 27.2.1, USB) and on an iOS Simulator. Wi-Fi connections and the npm release come
> next. Until then, run it
> from a clone ([see below](#run-from-a-clone)). Star or watch the repo to hear when it ships.

An MCP server for Claude Code, Cursor, Codex and Windsurf. Your agent calls one tool, and
the app is built with `xcodebuild`, installed and launched on your iPhone with
`xcrun devicectl`, and comes back as a 512 px screenshot. If the build fails, the agent gets
the compiler errors, not 400 lines of build log.

## The problem

A booted iOS Simulator is a second operating system running on your Mac. On an 8 GB Mac
that memory comes straight out of what your editor, your browser and your AI agents need.

| | iOS Simulator | iphone-relay-mcp + your iPhone |
| :--- | :--- | :--- |
| Memory on the Mac | ~1 GB for one idle simulator (230 processes), before your app runs | 0 MB: the app runs on the phone |
| Performance | Mac hardware pretending to be a phone | Real device: real GPU, camera, sensors, thermals |
| Parallel agents | Each agent tends to boot its own simulator | Agents take turns on one iPhone through a FIFO queue |
| Failed build output | Full `xcodebuild` log | Only the errors, about 98% smaller |

Measured on an 8 GB M2 Mac with Xcode 27.2 and an iPhone 17 Pro simulator (iOS 26.5), with
the Simulator window closed. To check your own machine while a simulator is booted:

```bash
ps -axo rss=,command= | awk '/CoreSimulator|launchd_sim|simruntime/ && !/awk/ {s+=$1; n++} END {printf "%d processes, %.2f GB\n", n, s/1048576}'
```

## Why iphone-relay-mcp

**A queue for parallel agents.** Running three or four agent sessions at once is normal now,
but there is only one iPhone on the desk. Every session waits its turn in a FIFO queue
stored in `~/.iphone-relay/lock.json`. If an agent crashes or the Mac sleeps, its turn
expires after 180 seconds and the next one goes. A job that loses its turn is stopped, so two
agents never drive the phone at the same time.

**A log trimmer built for tokens.** A failed build is reduced to the error lines, the source
lines around them and a hint. On real Xcode 27.2 failures, a compile error log goes from
382 lines to 25 (98.4% smaller) and a linker error from 367 lines to 11 (99.2% smaller).
This is what the agent sees for a linker failure:

```text
Build failed (link): 3 errors.

Undefined symbols for architecture arm64:
  "_iphone_relay_missing_symbol", referenced from:
      one-time initialization function for linkedValue in Missing.o

ld: symbol(s) not found for architecture arm64

clang: linker command failed with exit code 1 (use -v to see invocation)

Hint: Check that every referenced symbol's framework or library is linked to the target.
```

**One call from code to screenshot.** `deploy_and_verify` waits for the device, builds,
installs, launches, waits a few seconds and returns a screenshot. That's one tool call
instead of four.

**Nothing extra to install.** It uses what Xcode already ships: `xcodebuild`,
`xcrun devicectl` and `sips`. No WebDriverAgent, no `go-ios`, no Python, no `sharp`. The
only npm dependencies are the MCP SDK and `zod`.

## Quick start

### Prerequisites

- A Mac with Xcode 15 or later and its command line tools. Screenshots use
  `devicectl device capture`, which some older Xcode versions don't have. Developed and
  tested on Xcode 27.2.
- An iPhone with Developer Mode on: Settings > Privacy & Security > Developer Mode.
- The iPhone paired with the Mac: connect it by USB and tap **Trust**. To use Wi-Fi later,
  pair it once in Xcode under Window > Devices and Simulators.
- The project's signing set up once in Xcode (a team under Signing & Capabilities).

### Add it to your agent

These commands work once the package is published to npm. Until then, use
[Run from a clone](#run-from-a-clone).

**Claude Code**

```bash
claude mcp add iphone-relay -- npx -y iphone-relay-mcp
```

**Cursor** (`~/.cursor/mcp.json`) and **Windsurf** (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "iphone-relay": {
      "command": "npx",
      "args": ["-y", "iphone-relay-mcp"]
    }
  }
}
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.iphone-relay]
command = "npx"
args = ["-y", "iphone-relay-mcp"]
```

### Run from a clone

```bash
git clone https://github.com/erenemrearik/iphone-relay-mcp.git
cd iphone-relay-mcp
npm install && npm run build
claude mcp add iphone-relay -- node "$PWD/dist/index.js"
```

For other clients, use `node` as the command and the absolute path to `dist/index.js` as the
only argument.

## Tools

| Tool | Inputs | Example prompt |
| :--- | :--- | :--- |
| `list_devices` | none | "Which iPhones can you deploy to?" |
| `deploy_and_verify` | `projectPath`, `scheme`, `bundleId?`, `deviceId?`, `waitSeconds` (3), `takeScreenshot` (true) | "Build MyApp on my iPhone and show me the home screen." |
| `get_device_logs` | `bundleId`, `deviceId?`, `source` (console), `seconds` (5), `lines` (50), `processName?` | "The app crashed on launch. What does the log say?" |
| `queue_status` | none | "Is another agent using the iPhone right now?" |

`bundleId` is optional for `deploy_and_verify`: it is read from the build settings when you
leave it out.

`get_device_logs` has two sources. `console` (the default) relaunches the app with its console
attached for a few seconds, which captures `print` output and Swift fatal errors; if the app
dies during that time, the crash report summary is added. `crash` returns only the newest crash
report (exception, reason and the crashed thread's top frames) and doesn't relaunch anything.
`os_log` and `Logger` messages don't go to the console stream, so they don't show up there.

## How it compares

| | iphone-relay-mcp | [XcodeBuildMCP](https://github.com/getsentry/XcodeBuildMCP) | [mobile-mcp](https://github.com/mobile-next/mobile-mcp) |
| :--- | :--- | :--- | :--- |
| Focus | Build, run and screenshot on one physical iPhone | Full Xcode workflow: simulators, devices, macOS, tests | UI automation on iOS and Android |
| Tool surface | 4 tools | Large, many workflows | Medium, UI focused |
| Physical iPhone setup | Pair once, nothing installed on the phone | Native Xcode tooling | WebDriverAgent on the phone, plus `go-ios` for tunneling |
| Several agents, one device | FIFO queue with crash recovery | Not a focus | Not a focus |
| Failed build output | Errors only, with source context | See its docs | Not applicable |
| Taps and swipes | No | Simulator UI automation | Yes |

Pick XcodeBuildMCP if you want the whole Xcode toolbox. Pick mobile-mcp if your agent needs
to tap through the UI. Pick iphone-relay-mcp if you want a small, cheap tool that puts the app
on your phone and shows you the result.

## Architecture

```mermaid
flowchart LR
    A1[Claude Code session] --> Q
    A2[Cursor session] --> Q
    A3[Codex session] --> Q
    Q["FIFO device queue<br/>~/.iphone-relay/lock.json"] --> B["xcodebuild<br/>+ log trimmer"]
    B --> D["xcrun devicectl<br/>install, launch, screenshot, logs"]
    D --> P((iPhone))
    D --> S["sips<br/>512 px JPEG"]
    S --> A1
```

Each agent session starts its own server process over stdio. The processes coordinate through
a lock file guarded by a small file mutex and atomic renames, so they need no daemon.

## Troubleshooting

**"Device locked. Unlock your iPhone and retry."** Installing and launching need an unlocked
phone. Unlock it, or set Auto-Lock to a longer time while you work.

**"Code signing failed" or "requires a development team".** Open the project in Xcode once,
choose your team under Signing & Capabilities, and run the tool again.

**"Developer Mode is off."** Settings > Privacy & Security > Developer Mode, turn it on, and
let the phone restart.

**The iPhone is not in `list_devices`.** Check that the phone shows up in Xcode under Window >
Devices and Simulators. Simulators are left out on purpose.

**USB or Wi-Fi?** Both work once the phone is paired. USB is faster and more reliable for
installs. Over Wi-Fi the phone and the Mac must be on the same network.

**The first build times out in my agent.** A cold build of a large project can take minutes.
The server sends MCP progress notifications while it waits and builds; if your client still
gives up, raise its MCP tool timeout.

**Another agent is holding the device.** Call `queue_status` to see who holds it and for how
long. If that process crashed, its turn expires after 180 seconds.

## Contributing

Issues and pull requests are welcome.

```bash
git clone https://github.com/erenemrearik/iphone-relay-mcp.git
cd iphone-relay-mcp
npm install
git config core.hooksPath .githooks
npm run typecheck && npm test
```

`npm run test:integration` runs the real pipeline (build, install, launch, screenshot)
against a booted iOS Simulator. It takes about a minute on a cold build.

- Commits follow [Conventional Commits](https://www.conventionalcommits.org) (`feat:`,
  `fix:`, `docs:`...). The hooks in `.githooks/` check the format.
- Test fixtures in `src/apple/__fixtures__` are real, sanitized Xcode output. If you see a
  failure the log trimmer handles badly, a sanitized log as a fixture is the most useful
  contribution.
- Read [CLAUDE.md](CLAUDE.md) for the code rules. The most important one: nothing in `src/`
  may write to stdout, because stdout carries the MCP protocol.

## License

[MIT](LICENSE) © Eren Emre Arık
