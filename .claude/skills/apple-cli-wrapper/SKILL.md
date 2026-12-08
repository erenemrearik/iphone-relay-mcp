---
name: apple-cli-wrapper
description: Safely run and parse Apple's command-line tools (xcodebuild, xcrun devicectl, sips) from Node for iphone-relay-mcp. Use when writing or changing code that builds an Xcode project, lists, installs on, launches on or screenshots a device, reads device logs or crash reports, trims build logs, or resizes images.
---

# Apple CLI wrapper

How to call `xcodebuild`, `xcrun devicectl` and `sips` so the results are reliable, safe and
cheap to hand to a language model.

Facts below are marked **[verified]** when they were checked on Xcode 27.2
(`devicectl` 651.32) on 2026-12-09, and **[unverified]** when they still need a check against
a real connected iPhone. When you confirm an unverified fact, capture the output as a test
fixture and update the mark here.

## 1. Always go through `exec.ts`

- `spawn(cmd, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] })`. Arguments are an
  array; user input is never concatenated into a command string.
- Call Apple tools as `xcrun <tool> ...` or by name (`xcodebuild`, `sips`), never through a
  shell.
- Every call has a timeout. Spawn with `detached: true` and kill the whole process group on
  timeout (`process.kill(-child.pid, "SIGTERM")`, then `SIGKILL` after a grace period):
  `xcodebuild` starts compiler and linker children that outlive the parent otherwise.
- Do not buffer unbounded output. Stream lines through a filter and keep a bounded tail
  (for example the last 2,000 lines) plus every line the trimmer flags.

## 2. `devicectl`: prefer JSON files over stdout parsing

Human-readable `devicectl` output changes between Xcode releases. Use `--json-output <file>`
and parse the file.

```text
xcrun devicectl list devices --quiet --json-output <tmpdir>/devices.json
```

- `--json-output -` writes JSON to stdout in Xcode 27 **[verified]**, but a file path is the
  portable choice across Xcode versions. Some commands (for example `process launch --console`)
  reject stdout JSON **[verified]**.
- Parse the file with a zod schema and ignore unknown fields. Treat a missing field as "not
  known", not as a crash.

### Device list shape **[verified]**

Devices are in `result.devices[]`. Fields we use:

| Field | Meaning |
| :--- | :--- |
| `hardwareProperties.platform` | `"iOS"` for iPhone and iPad. Note: it is under `hardwareProperties`, not `deviceProperties`. |
| `hardwareProperties.reality` | `"physical"` or `"simulated"`. **Xcode 27 lists simulators here too.** Filter on `"physical"` or the tool will offer simulators. |
| `hardwareProperties.deviceType` | `"iPhone"`, `"iPad"`, ... |
| `hardwareProperties.udid` | UDID to pass to `xcodebuild -destination id=<udid>` and to `devicectl --device`. |
| `deviceProperties.name` | User-visible device name. |
| `deviceProperties.osVersionNumber` | For example `"26.5"`. |
| `deviceProperties.ddiServicesAvailable` | Developer disk image services ready. |
| `connectionProperties.pairingState` | `"paired"` when trusted. |
| `connectionProperties.transportType` | Simulators report `"sameMachine"` **[verified]**. Physical devices report `"wired"` (USB) or `"localNetwork"` (Wi-Fi) **[unverified]**. |
| `connectionProperties.tunnelState` | `"connected"` / `"disconnected"`; a physical device must be reachable to install. |

Filter for the tool: `platform === "iOS"`, `reality === "physical"`,
`pairingState === "paired"`, and optionally `deviceType === "iPhone"`.

### Device commands **[verified syntax]**

```text
xcrun devicectl device info lockState         --device <udid> --json-output <file>
xcrun devicectl device install app            --device <udid> <path/to/App.app>
xcrun devicectl device process launch         --device <udid> --terminate-existing <bundleId>
xcrun devicectl device capture screenshot     --device <udid> --destination <file.png>
xcrun devicectl device copy from              --device <udid> --domain-type systemCrashLogs --source <path> --destination <dir>
```

- `capture screenshot` writes a PNG and requires the destination to end in `.png`
  **[verified]**. It is missing from some older Xcode releases **[unverified which]**; if the
  subcommand is unknown, return "Screenshots need a newer Xcode" instead of a raw usage dump.
- `info lockState` field names in the JSON **[unverified]**: capture a fixture from a real
  device before writing the parser.
- `process launch --console` attaches the app's stdout and **blocks until the app exits**;
  signals sent to `devicectl` are forwarded to the app **[verified from help text]**. Never
  use `--console` inside `deploy_and_verify`.
- Device logs: `devicectl` has no general syslog stream. Candidates for `get_device_logs`,
  to decide in Phase 3: crash reports via `copy from --domain-type systemCrashLogs` (newest
  `.ips` whose process name matches the app), or a bounded `process launch --console` run.
  Check each against a real device before choosing.

## 3. `xcodebuild`

```text
xcodebuild
  (-project <path>.xcodeproj | -workspace <path>.xcworkspace)
  -scheme <scheme>
  -configuration Debug
  -destination id=<udid>
  -derivedDataPath ~/.iphone-relay/DerivedData/<projectName>-<hash8>
  -allowProvisioningUpdates
  build
```

- Pick `-project` or `-workspace` from the path extension. Never pass both.
- Derived data path: one folder per absolute project path (`<name>-<first 8 hex of sha256>`),
  outside the temp directory, so incremental builds stay fast and parallel agents on
  different projects never share build products.
- Locate the `.app` from build settings, not by guessing:
  `xcodebuild <same project/scheme/destination/derivedData args> -showBuildSettings -json`,
  then `TARGET_BUILD_DIR` + `/` + `WRAPPER_NAME` of the target whose `WRAPPER_EXTENSION` is
  `app`. Fallback: the single `*.app` in
  `<derivedData>/Build/Products/Debug-iphoneos/`.
- Exit code 65 means the build failed; read the trimmed log, not the code.

## 4. Smart Log Trimmer

Goal: hand the agent only what it needs to fix the build. Keep:

| Kind | Pattern |
| :--- | :--- |
| Swift / Clang compile error | `^(?<file>/[^:]+):(?<line>\d+):(?<col>\d+): error: (?<msg>.+)$` |
| Error without location | `^error: .+` (signing, provisioning, missing scheme) |
| Linker | `^ld: .+`, `^Undefined symbols for architecture .+`, the indented `"_symbol", referenced from:` lines that follow, `^clang: error: linker command failed` |
| Code signing | lines containing `Signing for "`, `requires a development team`, `No profiles for`, `No Account for Team`, `Provisioning profile` |
| Final status | `** BUILD FAILED **`, and the `The following build commands failed:` block (capped) |

Rules:

- Deduplicate: the same `file:line:col: error:` often appears several times.
- For each located error, add 3 lines of source context around `line`, read from the file
  itself (the build log does not always contain the source).
- Make paths relative to the project directory when they are inside it.
- Cap at 20 errors and say how many more there were.
- Warnings are dropped unless the build failed with no errors found; then return the last
  30 lines of the log as a fallback so the agent is never left with nothing.
- Test against real captured failure logs in `src/apple/__fixtures__/` (compile error,
  linker error, signing error, missing scheme).

## 5. `sips` image shrink

```text
sips -g pixelWidth -g pixelHeight <in.png>
sips -s format jpeg -s formatOptions 70 --resampleWidth 512 <in.png> --out <out.jpg>
```

- Read the width first and only resample when it is wider than 512 px; keep the aspect ratio.
- `formatOptions` takes `low|normal|high|best` or a percentage; 60 to 75 keeps text legible.
- Read the JPEG and return it base64-encoded with `mimeType: "image/jpeg"`.

## 6. Temporary files

- Create one directory per run: `fs.mkdtemp(path.join(os.tmpdir(), "iphone-relay-"))`.
  On macOS `os.tmpdir()` is under `/var/folders`, not `/tmp`; use it anyway.
- Remove it in `finally` with `fs.rm(dir, { recursive: true, force: true })`.
- Never write temp files into the user's project.

## Output of this skill

When you finish a wrapper, it should provide: a typed function with a timeout parameter, a
zod-validated parse of any JSON, an actionable error type (`kind` + message for the agent),
cleanup in `finally`, and a test using a captured fixture.
