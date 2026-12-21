---
name: apple-cli-wrapper
description: Safely run and parse Apple's command-line tools (xcodebuild, xcrun devicectl, sips) from Node for iphone-relay-mcp. Use when writing or changing code that builds an Xcode project, lists, installs on, launches on or screenshots a device, reads device logs or crash reports, trims build logs, or resizes images.
---

# Apple CLI wrapper

How to call `xcodebuild`, `xcrun devicectl` and `sips` so the results are reliable, safe and
cheap to hand to a language model.

Facts below are marked **[verified]** when they were checked on Xcode 27.2
(`devicectl` 651.32) on 2026-12-09, **[verified on iPhone]** when they were also checked on a
physical iPhone 17 Pro with iOS 27.2.1 over USB the same day, and **[unverified]** when they
still need a check against a real connected iPhone. When you confirm an unverified fact, capture the output as a test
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

Devices are in `result.devices[]`. **devicectl 651.32 marks `hardwareProperties`,
`deviceProperties` and `connectionProperties` as deprecated** (a `_deprecationNotice` on each
device) in favor of `properties.{connection,hardware,software,state}` **[verified on iPhone]**.
Read `properties` first and fall back to the old fields; see `fieldsOf` in `devicectlParse.ts`.
New-shape paths: `properties.state.name`, `properties.hardware.{udid,platform,reality,deviceType}`,
`properties.software.osVersionNumber.stringValue`, `properties.connection.{pairingState,transportType}`.

Old-shape fields we use:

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
| `connectionProperties.transportType` | Simulators report `"sameMachine"` **[verified]**. Physical devices report `"wired"` over USB **[verified on iPhone]** and `"localNetwork"` over Wi-Fi **[verified on iPhone]**: a full deploy over Wi-Fi took 27 s (build 13.0 s, install 4.3 s, launch 0.9 s). |
| `connectionProperties.tunnelState` | `"connected"` / `"disconnected"`; a physical device must be reachable to install. |

Filter for the tool: `platform === "iOS"`, `reality === "physical"`,
`pairingState === "paired"`, and optionally `deviceType === "iPhone"`.

### Device commands **[verified syntax]**

```text
xcrun devicectl device info lockState         --device <udid> --json-output <file>
xcrun devicectl device info processes         --device <udid> --filter "processIdentifier == <pid>" --json-output <file>
xcrun devicectl device install app            --device <udid> <path/to/App.app>
xcrun devicectl device process launch         --device <udid> --terminate-existing <bundleId>
xcrun devicectl device capture screenshot     --device <udid> --destination <file.png>
xcrun devicectl device copy from              --device <udid> --domain-type systemCrashLogs --source <path> --destination <dir>
```

- `capture screenshot` writes a PNG and requires the destination to end in `.png`
  **[verified]**. Its result carries `width`, `height` and `destination`; `process launch`
  returns `process.processIdentifier` **[verified on a simulator, 2026-12-09]**. It is missing from some older Xcode releases **[unverified which]**; if the
  subcommand is unknown, return "Screenshots need a newer Xcode" instead of a raw usage dump.
- `info lockState` and `info files --domain-type systemCrashLogs` fail on simulators with
  CoreDevice error 1001 ("capability ... is not supported by this device") **[verified]**.
  On a physical iPhone **[verified on iPhone]**:
  - `info lockState` returns `{ deviceIdentifier, passcodeRequired, unlockedSinceBoot }`.
    `passcodeRequired` is `true` while the screen is locked and `false` once unlocked;
    `unlockedSinceBoot` stays `true` either way.
  - `info files --domain-type systemCrashLogs` lists every app's reports (hundreds of files):
    `{ name, relativePath, metadata: { lastModDate, size, extendedAttributes }, resources }`.
    **The date is nested in `metadata`**, with one-second resolution; break ties by name.
  - iOS writes the `.ips` file about a second **after** the process dies. Reading "the newest
    report" right after a crash returns the previous crash. Take the list of report paths
    before relaunching and wait for a path that was not on it.
  - `info processes --filter "processIdentifier == <pid>"` runs the NSPredicate on the device
    and returns `{ deviceIdentifier, runningProcesses: [{ executable, processIdentifier }] }`,
    an empty array once the process is gone. About 0.7 s over Wi-Fi, versus 590 entries
    unfiltered. `deploy_and_verify` uses it to spot a crash during the wait **[verified on
    iPhone, 2026-12-10]**.
  - Installing on a locked iPhone succeeds; launching fails with CoreDevice error 10002 whose
    underlying error is `FBSOpenApplicationErrorDomain` code 7 (`BSErrorCodeDescription`
    `"Locked"`). The "locked" text match in `mapDeviceError` turns it into "Unlock your iPhone
    and retry."
- Failure documents look like `{ info: { outcome: "failed" }, error: { code, domain,
  userInfo: { NSLocalizedDescription: { string } } } }`. Code 1000 means the device was not
  found **[verified]**.
- `process launch --console` attaches the app's stdout and **blocks until the app exits**;
  signals sent to `devicectl` are forwarded to the app **[verified from help text]**. Never
  use `--console` inside `deploy_and_verify`.
- `process launch` takes `--environment-variables <JSON>`, `--payload-url <url>` and app
  arguments after `--`; `--quiet --json-output` must come before that `--`. A URL whose scheme no
  app handles still exits 0 **[verified on iPhone, 2026-12-22]**.
- Device logs: `devicectl` has no general syslog stream. `get_device_logs` uses both:
  - a bounded `process launch --console` run. App `print` output arrives on stdout and Swift
    fatal errors on stderr, each line ending in `\r` (it is a pseudo-terminal). devicectl adds
    its own lines ("Launched application with ...", "Waiting for the application to
    terminate...", "App terminated due to signal 5.") and exits by itself when the app dies
    **[verified on a simulator]**. `os_log` / `Logger` output is on stderr only when the app is
    launched with `OS_ACTIVITY_DT_MODE=enable`, as Xcode does; private values are then shown in
    clear text, and debug-level messages also need `OS_ACTIVITY_MODE=debug` **[verified on
    iPhone, 2026-12-22]**.
  - the newest `.ips` crash report: line 1 is a JSON header (`app_name`, `app_version`,
    `bundleID`), the rest is a JSON body with `exception`, `termination`, `faultingThread`,
    `threads[].frames[]` (`imageIndex`, `symbol`, `symbolLocation`) and `usedImages[]`
    **[verified with a real iOS app crash, also on iPhone]**. Image names can fill the whole
    26-character column (`libswift_Concurrency.dylib`), so always put a space after the padding.
  - On a physical iPhone, stdout and stderr lines of `--console` can arrive in either order
    (the fatal error line sometimes comes before the last `print`) **[verified on iPhone]**.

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

### Appearance **[verified on iPhone, 2026-12-22]**

- `device info appearance` returns `userInterfaceStyle` (`dark`), `textSize` (`"Extra Small"`) and
  `largerAccessibilitySizesEnabled`. `device settings appearance` takes `--mode`, `--text-size`
  and `--larger-accessibility-sizes on|off`; its size names are the lowercase, hyphenated form of
  the ones it reports (all 12 checked). Accessibility sizes need the switch on.
- The settings are global to the phone. Whether light/dark is on Automatic is not reported.

### Tests **[verified on iPhone, Xcode 27.2, 2026-12-22]**

- `xcodebuild ... -resultBundlePath <new path> -collect-test-diagnostics never test`, then
  `xcrun xcresulttool get test-results tests --path <bundle>` for JSON on stdout. Without
  `never`, a failure starts a sysdiagnose of the phone.
- Exit 65 covers failed tests and failed builds; a failed build still leaves a readable bundle with
  no test cases. Exit 66 with "is not currently configured for the test action" means no test
  target. An `-only-testing` filter that matches nothing exits 0 with zero tests.
- `-only-testing` needs the parentheses of Swift Testing functions (`Target/adds()`); XCTest methods
  work without. `nodeIdentifierURL` carries the right form.
- A crash marks every test that was running in the process as failed with the same `Crash:` message.
- UI tests give the same JSON with `nodeType` "UI test bundle". An app that crashes during one is reported
  as `<bundle id> crashed`, without a source location.
- `duration` strings are localized (`0,019s`); do not parse them.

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
- Swift 6 prints its own source excerpt after each error (` 4 |     code`, then
  `` |   `- error: ...``). Keep that block as the context instead of reading the file, and never
  treat its `- error:` lines as new diagnostics. The same error is printed twice (emit-module
  and compile), so deduplicate **[verified, Xcode 27.2]**.
- Linker lines are prefixed `<project>.xcodeproj: <target>: ld: warning:` (drop) and
  `... clang: error: linker command failed` (keep) **[verified]**.
- Test against real captured failure logs in `src/apple/__fixtures__/xcodebuild/` (compile,
  linker, signing, missing scheme). To capture new ones, build the `SampleApp` fixture project
  in a temp copy with an injected error, then sanitize paths before committing.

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

## Failure shapes captured in Phase 3 (Xcode 27.2, 2026-12-09)

- A failed `process launch` document carries the useful reason outside the title:
  `userInfo.NSLocalizedDescription` ("The application failed to launch."),
  `NSLocalizedFailureReason` ("... is not installed."), `NSLocalizedRecoverySuggestion`, and a
  nested `NSUnderlyingError.error.userInfo`. Strings are wrapped as `{ "string": ... }`. Read all
  of them **[verified]**. Fixture: `devicectl/error-launch-not-installed.json`.
- With `--console` there is no JSON. A launch failure prints `ERROR: <title> (com.apple...)` on
  stderr, then indented `NSLocalizedFailureReason = ...` lines, and exits 1 **[verified]**.
  Treat a non-zero exit as a launch failure only if no "Launched application with ..." line was
  seen; that line can arrive after the app's first output lines.
- `xcodebuild` with an unknown `-destination id=...` exits 70 and prints
  `xcodebuild: error: Unable to find a device matching the provided destination specifier:`,
  then tab-indented lists of compatible and incompatible destinations; an ineligible one ends in
  `error:<reason>` **[verified]**.
- A package that cannot be fetched makes `xcodebuild` exit 74 with
  `xcodebuild: error: Could not resolve package dependencies:` and the failing git command on
  the indented lines below **[verified]**.
- `-showBuildSettings -json` entries carry `PLATFORM_NAME` (`iphoneos`) and `PRODUCT_TYPE`
  (`com.apple.product-type.application`); use them to skip watch apps and App Clips
  **[verified]**.
- The lock state key on a physical iPhone is `passcodeRequired` **[verified on iPhone]**. Only
  exact keys are read (`isLocked`, `locked`, `deviceIsLocked`, `passcodeRequired`);
  `unlockedSinceBoot` says nothing about the current state.
- `devicectl` has no tap, swipe or type command, and Xcode 27.2's MCP interaction tools
  (`DeviceInteractionStartSession`, `DeviceInteractionSynthesize`) only accept simulators. A
  physical iPhone is rejected with "The device you are targeting is not supported for Device
  Interaction. Supported: iOS [Simulator] 27.0+", even though the tool description says
  "physical device or simulator" **[verified on iPhone, 2026-12-10]**. Recheck on each Xcode
  release before adding taps here.
