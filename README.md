<div align="center">

<img src="https://raw.githubusercontent.com/erenemrearik/iphone-relay-mcp/main/docs/logo.png" width="96" height="96" alt="">

# iPhone Relay MCP

**Build, install and debug iOS apps on a real iPhone with Claude Code, Cursor or Codex.**

Multiple agents share one phone through a queue. No simulator required.

[Analyze captured Xcode logs on Linux or macOS](#standalone-xcode-log-analysis) without a phone.

[![npm](https://img.shields.io/npm/v/iphone-relay-mcp?color=cb3837&logo=npm)](https://www.npmjs.com/package/iphone-relay-mcp)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![macOS](https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white)](#prerequisites)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Native dependencies: 0](https://img.shields.io/badge/native%20deps-0-brightgreen)](#why-iphone-relay-mcp)
[![iPhone Relay on Glama](https://glama.ai/mcp/servers/erenemrearik/iphone-relay-mcp/badges/score.svg)](https://glama.ai/mcp/servers/erenemrearik/iphone-relay-mcp)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-erenemrearik-iphone-relay-mcp-99d1d6aa/badge.svg)](https://www.tensorblock.co/mcp/servers/github-erenemrearik-iphone-relay-mcp-99d1d6aa)

<img src="https://raw.githubusercontent.com/erenemrearik/iphone-relay-mcp/main/docs/demo.gif" width="720" alt="Two agents share one iPhone. The first deploy crashes and deploy_and_verify returns the crash report pointing at ContentView.todaysPick. After the fix, the second deploy returns a screenshot of the app.">

</div>

One call to `deploy_and_verify` builds and launches your app, then returns a 512 px
screenshot, a crash report or a short build error. In one [compiler failure](#why-iphone-relay-mcp),
the agent received 25 lines instead of 382.

## Quick start

On a Mac with **Node.js 20+**, Xcode and a paired iPhone, choose **one** client below.
[First time deploying to this phone?](#prerequisites) Check signing and Developer Mode first.

### Claude Code

```bash
claude mcp add iphone-relay -- npx -y iphone-relay-mcp
```

### Cursor

Add this entry to `~/.cursor/mcp.json`. If the file already has an `mcpServers` object,
merge the `iphone-relay` entry into it. Windsurf uses the same JSON in `~/.codeium/windsurf/mcp_config.json`.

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

### Claude Desktop

Open **Settings → Developer → Edit Config** on macOS. Merge this entry into
`~/Library/Application Support/Claude/claude_desktop_config.json`, then quit and reopen Claude.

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

### Codex

```bash
codex mcp add iphone-relay -- npx -y iphone-relay-mcp
```

### Try it

Start a new session and ask **“Which iPhones can you deploy to? Use `list_devices`.”**
Check the device name and connection before you deploy. If the list is empty,
see [Troubleshooting](#troubleshooting).

With your trusted project open and the phone unlocked, ask
**“Build and launch this app on my iPhone with `deploy_and_verify`. Show me the screenshot
or explain the first error.”** If you have multiple devices, specify the phone by name.

## Standalone Xcode log analysis

Linux and the Glama sandbox expose just **`analyze_xcode_log`**. The tool parses text from
a previous `xcodebuild` run. It cannot build an app or connect to a phone. On macOS the
default server keeps its five device tools. Start a separate process with `--logs-only`
to inspect logs without accessing the device queue.

With Node.js 20+ and npm, run from the repository root:

```bash
npm ci
npm run build
claude mcp add xcode-logs -- node "$PWD/dist/index.js" --logs-only
```

In Glama Inspector, choose `analyze_xcode_log` and paste the build output in `log`.
Example MCP arguments:

```json
{
  "log": "/work/App/View.swift:7:12: error: cannot find 'title' in scope\n** BUILD FAILED **",
  "projectDir": "/work/App",
  "maxDiagnostics": 10
}
```

Expect a compile diagnostic at `View.swift:7:12`. The optional `projectDir` only shortens
displayed paths. No files are opened. The tool groups repeated errors, preserves compiler
context and suggests next steps for signing, linking, packages, configuration and destinations.
A partial log with no explicit outcome has unknown status. A failed build is a valid result.

Supply one plain-text build at a time (up to 1,048,576 characters). The tool clips lines
after 4,096 characters, shows up to 10 distinct diagnostics by default (1–20) and caps
the summary at about 16,000 characters. Redact credentials, private paths and source
before sharing logs. A hosted client or sandbox receives all submitted text.

### Goose CLI

With a model provider configured in Goose and Node.js 20+ with npm on your PATH,
try a sample Swift error without cloning the repository or installing Xcode.

```bash
goose run --no-profile \
  --with-extension "npx -y iphone-relay-mcp@0.5.0 --logs-only" \
  -t "Use analyze_xcode_log on this build output: /tmp/Demo.swift:17:9: error: cannot find 'missingValue' in scope"
```

Look for one compile error at `/tmp/Demo.swift:17:9`. The `--logs-only` flag
limits this server to log analysis. This command was tested on Linux under WSL
with Goose CLI 1.64.0 and Node.js 22.22.0.

**WSL tip** · If Goose times out during startup, run `which node npm npx`.
Use a Linux Node.js installation on the WSL filesystem. In our tests, moving
Node.js and npm off `/mnt/c` fixed the handshake even with the project still there.

## Prerequisites

- A Mac with Xcode 15 or later and its command line tools. Screenshots use
  `devicectl device capture`, which some older Xcode versions don't have. Developed and
  tested on Xcode 27.2.
- An iPhone with Developer Mode on: Settings > Privacy & Security > Developer Mode.
- The iPhone paired with the Mac: connect it by USB and tap **Trust**. To use Wi-Fi later,
  pair it once in Xcode under Window > Devices and Simulators.
- The project's signing set up once in Xcode (a team under Signing & Capabilities).

> Tested end to end with Xcode 27.2 on a physical iPhone 17 Pro (iOS 27.2.1) over USB and
> Wi-Fi, and on an iOS Simulator.

## Security and permissions

In device mode the server runs locally over stdio with your macOS account's permissions.
Only approve builds for projects you trust. Xcode can run project build scripts
and download dependencies.

| Action | What the server accesses |
| --- | --- |
| Discover and deploy | `xcrun devicectl` lists devices, installs the built app and launches it. Console capture relaunches the app. |
| Build | `xcodebuild` reads the project and uses your signing setup. Build artifacts persist under `~/.iphone-relay/DerivedData/` by default. |
| Coordinate sessions | The queue stores state in `~/.iphone-relay/lock.json`. Set `IPHONE_RELAY_HOME` consistently across agents to relocate the queue and build cache. |
| Capture output | `sips` resizes screenshots. The server removes temporary capture files during cleanup. |

Screenshots can include notifications. Console logs, crash reports and compiler excerpts can
contain private data. Your MCP client receives these results and may forward them to its model
provider. Use a test account and set `takeScreenshot` to `false` for sensitive screens.
[Report security issues privately](SECURITY.md).

## Why a real iPhone

Some things only show up on the device: the camera, Bluetooth, NFC, real performance and
heat, and how the app feels in your hand. A simulator also costs your Mac a lot of memory.
On an 8 GB M2 Mac, a booted iPhone 17 Pro simulator (iOS 26.5) with one app running took
**2.47 GB across 194 processes**, measured with `footprint --sum`. That memory comes out of
what your editor, your browser and your agents need.

If you stay on simulators, [simslim](https://github.com/MobAI-App/simslim) makes them much
lighter. If you'd rather test on the phone in your pocket, this server is for that.

## Why iphone-relay-mcp

**Several agents, one iPhone.** Running three or four agent sessions at once is normal now,
but there is only one iPhone on the desk. Every session waits its turn in a FIFO queue
stored in `~/.iphone-relay/lock.json`. If an agent crashes or the Mac sleeps, its turn
expires after 180 seconds and the next one goes. A job that loses its turn is stopped, so two
agents never drive the phone at the same time.

**The crash report from this run.** If the app dies within a few seconds of launch,
`deploy_and_verify` returns its crash report instead of a screenshot of the home screen.
iOS writes the report about a second after the app dies, so both `deploy_and_verify` and
`get_device_logs` note which reports existed before the launch and wait for the new one. The
agent reads why its own build crashed, not an older crash.

**Small enough to leave on.** Five tools in device mode. Their definitions are 7,150 bytes of
`tools/list` JSON, about 1,800 tokens in every session. See [context cost](#context-cost).

**A log trimmer built for tokens.** A failed build is reduced to the error lines, the source
lines around them and a hint. On real Xcode 27.2 failures, a compile error log goes from
382 lines to 25 (93.5% fewer lines) and a linker error from 367 lines to 11 (97.0% fewer lines).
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

**Nothing extra to install.** It uses what Xcode already ships: `xcodebuild`,
`xcrun devicectl` and `sips`. Nothing is installed on the phone except your app, Xcode
doesn't need to be open, and there is no `sudo` step. The only npm dependencies are the MCP
SDK's server package and `zod`: an install pulls in 4 packages.

## Tools

| Tool | Inputs | Example prompt |
| :--- | :--- | :--- |
| `list_devices` | none | "Which iPhones can you deploy to?" |
| `deploy_and_verify` | `projectPath`, `scheme`, `bundleId?`, `deviceId?`, `waitSeconds` (3), `takeScreenshot` (true), `appearance?`, `textSize?`, launch options | "Build MyApp on my iPhone and show me the home screen." |
| `get_device_logs` | `bundleId`, `deviceId?`, `source` (console), `seconds` (5), `lines` (50), `processName?`, `includeLogger` (true), launch options | "The app crashed on launch. What does the log say?" |
| `test_on_device` | `projectPath`, `scheme`, `deviceId?`, `onlyTesting?`, `timeoutMinutes` (15) | "Run the login tests on my iPhone and fix what fails." |
| `queue_status` | none | "Is another agent using the iPhone right now?" |

`bundleId` is optional for `deploy_and_verify`: it is read from the build settings when you
leave it out.

`get_device_logs` has two sources. `console` (the default) relaunches the app with its console
attached for a few seconds, which captures `print`, `Logger`, `os_log` and `NSLog` output and Swift fatal errors; if the app
dies during that time, the crash report from that run is added. `crash` returns only the
newest crash report (exception, reason and the crashed thread's top frames) and doesn't
relaunch anything.

`Logger` messages appear the way they do in Xcode's console: values marked private are shown in
clear text, and debug-level messages need `environment: {"OS_ACTIVITY_MODE": "debug"}`. Set
`includeLogger` to `false` when system frameworks log too much.

`appearance` (`light` or `dark`) and `textSize` (from `extra-small` to
`accessibility-extra-extra-extra-large`) take the screenshot in that look. iOS has no per-app
switch for this, so the whole iPhone changes for a few seconds and gets its own settings back
afterwards, also after a crash or a cancelled call. Two limits: if the server is killed outright
or the iPhone disconnects before that, you have to change them back in Settings, and Apple's tools
don't report whether light/dark is set to Automatic, so check that switch if you use it.

`test_on_device` runs the scheme's unit and UI tests (XCTest and Swift Testing) and returns the
counts plus the failing tests only, with message, file and line. `onlyTesting` takes the identifiers it prints,
so an agent can rerun just what failed. The scheme needs a test target.

`deploy_and_verify` and `get_device_logs` take the same optional launch options: `launchArguments`,
`environment` and `openUrl`, a deep link that the app opens at launch. An agent can go straight
to the screen it changed ("open myapp://item/42 and show me the result") or start the app in
another language with `["-AppleLanguages", "(tr)"]`.

## Taps and swipes

iphone-relay-mcp doesn't tap the screen. On a physical iPhone that needs either
WebDriverAgent installed on the phone or private device protocols, and both go against the
"only what Xcode ships" rule above. Xcode 27.2's own interaction tools would be the natural
choice, but they only accept simulators: pointed at a physical iPhone they answer
"Supported: iOS [Simulator] 27.0+".

For taps, run [iphone-control](https://github.com/Derrors/iphone-control) next to this
server. It drives a physical iPhone natively on iOS 27 and through WebDriverAgent on earlier
versions, and its setup can register itself with Claude Code and Codex. The two divide the
work:

1. `deploy_and_verify` builds, installs and launches the app and returns a first screenshot,
   or the crash report if the app dies on launch.
2. iphone-control taps, swipes and types through the flow you want to check.
3. If something goes wrong, `get_device_logs` returns the console output or the crash report.

iphone-control doesn't take part in the queue. When several agents share one phone, let a
single agent do the tapping.

## Context cost

Every MCP server's tool definitions are sent to the model in each session, whether the tools
are used or not. Measured as the size of the `tools/list` JSON on the same Mac (December 2026):

| Server | Tools | `tools/list` size | Roughly |
| :--- | ---: | ---: | ---: |
| iphone-relay-mcp (device mode) | 5 | 7,150 bytes | ~1,800 tokens |
| Xcode 27.2 MCP (`xcrun mcpbridge`) | 54 | 146,425 bytes | ~37,000 tokens |

Tokens are estimated at four bytes per token. To measure another server, list its tools with
any MCP client and count the bytes of the JSON.

## How it compares

| | iphone-relay-mcp | [Xcode 27 MCP](https://developer.apple.com/documentation/xcode/giving-external-agents-access-to-xcode) | [MobileBuildMCP](https://github.com/getsentry/MobileBuildMCP) | [mobile-mcp](https://github.com/mobile-next/mobile-mcp) | [iphone-control](https://github.com/Derrors/iphone-control) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Focus | Build, run, check and debug on a physical iPhone | Xcode itself: projects, builds, previews, tests | Full Xcode workflow, formerly XcodeBuildMCP | UI automation on iOS and Android | Driving a physical iPhone or iPad |
| Tool surface | 5 device tools or 1 standalone log tool | 54 tools | Up to 82 tools in 15 workflows; simulator tools on by default | UI focused | Device control |
| Builds your Xcode project onto a physical iPhone | Yes | Through Xcode | Yes | No, installs a built app | No |
| Taps on a physical iPhone | No, pair it with iphone-control | No, simulators only | Simulator UI automation | Yes, with WebDriverAgent | Yes |
| Needs Xcode open | No | Yes, or headless mode with `sudo` | No | No | No |
| Several agents, one device | FIFO queue with crash recovery | Not documented | Not documented | Not documented | Not documented |
| Crash report of the current run | Yes | Not documented | Not documented | Not documented | Not documented |

Pick Xcode's own server or MobileBuildMCP if you want the whole Xcode toolbox. Pick mobile-mcp
or iphone-control if the agent mostly taps through the UI. Pick iphone-relay-mcp for a small
tool that puts the app on your phone, shows the result and explains crashes, and add
iphone-control when you also need taps.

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

**"Device locked. Unlock your iPhone and retry."** Installing works while the phone is
locked, but launching doesn't. Unlock it, or set Auto-Lock to a longer time while you work.

**"Code signing failed" or "requires a development team".** Open the project in Xcode once,
choose your team under Signing & Capabilities, and run the tool again.

**"Developer Mode is off."** Settings > Privacy & Security > Developer Mode, turn it on, and
let the phone restart.

**The iPhone is not in `list_devices`.** Check that the phone shows up in Xcode under Window >
Devices and Simulators. Simulators are left out on purpose.

**USB or Wi-Fi?** Both work once the phone is paired, and `list_devices` shows which one is in
use. USB is faster for installs. Over Wi-Fi the phone and the Mac must be on the same network.

**The first build times out in my agent.** A cold build of a large project can take minutes.
The server sends MCP progress notifications while it waits and builds; if your client still
gives up, raise its MCP tool timeout.

**Another agent is holding the device.** Call `queue_status` to see who holds it and for how
long. If that process crashed, its turn expires after 180 seconds.

## Run from a clone

```bash
git clone https://github.com/erenemrearik/iphone-relay-mcp.git
cd iphone-relay-mcp
npm install && npm run build
claude mcp add iphone-relay -- node "$PWD/dist/index.js"
```

For other clients, use `node` as the command and the absolute path to `dist/index.js` as the
only argument.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the
tests and what makes a useful bug report. Questions and setups go to
[Discussions](https://github.com/erenemrearik/iphone-relay-mcp/discussions), and security
issues are reported privately as described in [SECURITY.md](SECURITY.md).

```bash
git clone https://github.com/erenemrearik/iphone-relay-mcp.git
cd iphone-relay-mcp
npm install
git config core.hooksPath .githooks
npm run typecheck && npm test
```

## License

[MIT](LICENSE) © Eren Emre Arık
