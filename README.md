# Internet Quality Monitor

A small local macOS utility for comparing Magenta, Drei and A1 connections and tariffs. It prioritizes latency, loss and responsiveness as well as bandwidth. Node.js + TypeScript + Express, vanilla HTML/CSS/JS, SSE and native SVG. Express serves the UI, and lightweight local readers handle spreadsheet imports. Completed measurements are stored as individual local JSON files. The app uses no database, background monitoring, external frontend assets or application telemetry.

I built this to see which of my internet connections holds up when latency spikes or a connection drops. Parallel Monitoring runs one session per network interface and plots gateway and internet latency, packet loss and outages on a shared timeline.

![Parallel Monitoring compares two connections and shows a 15-second outage on one of them](docs/parallel-monitoring.png)

*The screenshot uses synthetic measurements and example gateway addresses.*

## Install and start

Requires macOS Monterey or later and Node.js 22 or later (verified here with Node 24). Native `/sbin/ping`, `/sbin/route`, `networksetup`, `sw_vers`, `networkQuality` and `pbcopy` are supplied by macOS.

Install **the official Ookla CLI**, not the Python `speedtest-cli` package:

```sh
brew tap teamookla/speedtest
brew install teamookla/speedtest/speedtest
speedtest
```

Read and respond to Ookla’s license and GDPR prompts yourself in Terminal and let the initial test finish. Listing servers alone does not initialize consent. The application never supplies `--accept-license` or `--accept-gdpr`, and does not automate consent. See [Ookla’s official CLI page](https://www.speedtest.net/apps/cli) for installation and terms.

```sh
npm install
npm start
```

The server binds exclusively to `127.0.0.1`, defaults to **http://localhost:3000**, and opens your default browser. `NO_OPEN=1 npm start` suppresses browser opening. Change `port` in `config.json` if needed. No sudo is required. Ctrl+C cancels work and terminates measurement child processes.

### Select the server once

Open “Ookla server configuration”, click **List available servers**, choose a nearby server reachable from every provider, enter its numeric ID and save. Prefer a geographically suitable independent host; inspect the server operator yourself. Or run `npm run servers` and set `speedtest.serverId` in `config.json`. No guessed ID is shipped, and measurements require one. The actual result ID must match the pinned ID: unavailable or mismatched servers never trigger fallback. Server listing and config changes are disabled during a test.

## Web workflow

1. Manually connect your Mac to the desired router. Keep router position, Wi-Fi band, signal, other devices and background downloads as consistent as possible.
2. Select the provider and tariff (labels only). Provider selection loads defaults from `config.json`. Review network information; refresh after switching routers.
3. Click **Start measurement**. An expected-SSID mismatch requires explicit confirmation. Tariff and provider controls are frozen while testing; the backend also snapshots metadata and configuration.
4. Observe phases, elapsed times, live ICMP statistics and provisional download/upload rates from structured Ookla progress events. Cancel stops child processes. Browser disconnection does not cancel the test; reopening the page reconnects to its state.
5. Review the labeled KPIs, full ping tables, per-tool details, comparisons and latency chart.
6. Click **Copy Excel row**, then paste into Excel. **Copy Excel headers** gives its matching columns. **Copy raw JSON** includes samples, relevant raw responses, configuration, tool versions, network checks, warnings and errors, even after failure or cancellation. Clipboard failure opens a selected-text fallback. No web measurement copies automatically.

A successful, valid result enables normal Excel row export. Failed, cancelled and invalid results allow only JSON inspection. An **incomplete** result (Ookla succeeded but a subsequent phase failed) has a separate warned row export with `incomplete` status. Completed results remain visible until the next start. The history keeps completed web and CLI measurements across app restarts.

## CLI

Both interfaces use the same runner, parsers, statistics and TSV column definitions.

```sh
npm run doctor
npm run servers
npm run measure -- --headers
npm run measure -- --provider magenta --tariff 100/20
npm run measure -- --provider magenta --tariff 400/50
npm run measure -- --provider drei --tariff 150/30
npm run measure -- --provider a1 --tariff 150/30
```

Successful measurements print a TSV row and copy it using `pbcopy`. Header-only mode prints/copies headers without network tests. Progress and diagnostics go to stderr. Failures print inspectable JSON and exit nonzero. `--json` prints complete JSON (including on failure), `--no-copy` suppresses CLI clipboard access. Overrides are per run and recorded in metadata:

```sh
npm run measure -- --provider magenta --tariff 100/20 --server-id 12345 --idle-seconds 60 --interval-seconds 1 --cooldown-seconds 10 --timeout-seconds 120 --no-copy --json
```

Replace `12345` with a server you selected. `--confirm-ssid-mismatch` acknowledges a known expected-SSID conflict. CLI defaults to Magenta and its configured tariff when omitted. `npm run smoke -- --server-id <your-ID> --no-copy --json` is an optional **real, data-consuming** smoke run with 5 seconds idle and 1 second cooldown; its methodology differs from a standard comparison run.

## Configuration

`config.json` is validated at startup and when saving a server. It contains provider labels, default tariff capacities (A1 initially unspecified), optional `expectedSsids`, port, pinned server, tool timeouts, ping duration/interval/IP targets, response timeout and cooldown. Minimum ping interval is one second to avoid privileged subsecond ping behavior. Ping targets must be IP addresses. The router is added dynamically from the default route. Locale/timezone are fixed to `de-AT` / `Europe/Vienna` for stable exports.

Default methodology:

| Phase               | Procedure                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Idle                | Parallel native ping to router, Cloudflare 1.1.1.1 and Google 8.8.8.8; 60 seconds, 1 second interval, 2 second response timeout |
| Ookla + loaded ping | One pinned Ookla server; same three ping targets run in parallel with the full Speedtest process                                |
| Cooldown            | 10 seconds, no bandwidth tests                                                                                                  |
| Apple               | `networkQuality -c`, default simultaneous upload/download mode, 120 second external watchdog                                    |
| Preparation         | Per-target idle/loaded comparisons and validity checks                                                                          |

Tests otherwise run sequentially. Structured Ookla download/upload progress events are preserved in raw output and stream provisional speeds. Loaded ping covers **the full Ookla process lifetime**, including setup/finalization; it is not presented as a download-only or upload-only result. Apple’s endpoint is selected independently and recorded. Its variability limits cross-run comparisons. Metadata includes timestamps, macOS and tool versions, full methodology, selected provider/tariff and detected network information.

The default route, interface and available SSID are checked before/after each phase. A detected change invalidates the run. Changes that happen and revert between checks cannot be detected. Identical interfaces and gateways cannot prove that the provider stayed the same. In particular, modern macOS may withhold SSID; `networksetup` can even say “not associated” while Wi-Fi is active. The app does not infer a disconnection from that response alone. RSSI is read from the current network of the active interface using `system_profiler SPAirPortDataType -json -detailLevel basic -timeout 8`, without sudo. This optional query runs when refreshing network information and once in preflight (up to roughly 10 extra seconds), not during latency/bandwidth phases. It discards the raw system report and retains only the numeric RSSI; unavailable/redacted values remain null. Phase checks continue to inspect route, interface and SSID without repeating the slower signal query. No sudo is required. Location permission is requested only if you explicitly run the optional Wi-Fi setup command below.

## Metrics and statistics

- **Capacity** is throughput in Mbps; higher capacity helps multiple streams but does not ensure stability or responsiveness.
- **Idle latency** is delay with no intentional bandwidth load. **Loaded latency** measures delay while the link is occupied. A substantial increase can indicate bufferbloat, though these tests alone cannot isolate every cause.
- **Jitter** is the measurement tool’s variation metric. **Standard deviation** here is population deviation of received ICMP RTTs, not an interchangeable Ookla jitter measurement.
- **Packet loss** is sent packets without a qualifying response divided by packets sent. Sequence numbers and ping’s final transmitted count establish sent/lost packets, not timeout messages alone. Delayed responses within the configured timeout replace provisional gaps. At Ookla exit, loaded ping drains replies for the configured response timeout before cooldown. Duplicates never increase the unique-reply count. A reply above the timeout counts as a loss in the reported statistics. Its original RTT remains available if native ping printed it. The native summary is reported separately from timeout-filtered statistics. A failed ping process does not become zero latency. ICMP filtering can create loss unrelated to application traffic.
- **Median** is P50. **P95/P99** describe the upper tail: approximately 95%/99% of received RTTs are below that value. All percentiles use linear interpolation at index `(n − 1) × p` (R/Excel inclusive, type 7). Missing responses are excluded from latency statistics and retained as `null` samples. Population standard deviation divides squared deviations by `n`. Spike counts use strict `>50`, `>100`, `>200` ms. Consecutive loss follows transmitted sequence order. Empty latency sets produce null metrics, never invented zeros.
- **Apple responsiveness** is round trips per minute (RPM), higher is better. Equivalent loaded milliseconds are derived as `60,000 / RPM` unless explicitly available. Idle RPM is derived as `60,000 / base_rtt` when absent. Transport, TLS, HTTP and loaded HTTP sample arrays are summarized using arithmetic means, with originals retained.
- Ookla machine-readable `bandwidth` is **bytes/s**: multiply by 8 and divide by 1,000,000 for Mbps. Loaded latency uses its reported `latency.iqm`. Byte totals stay bytes; execution duration uses wall-clock seconds.
- Apple `dl_throughput` / `ul_throughput` are **bits/s**, divided by 1,000,000. Native classification and accuracy fields stay unavailable if this JSON version does not report them; no official classification is invented from RPM.
- Per-target comparisons are loaded minus idle median, mean and P95 in ms, and packet-loss change in percentage points.

ICMP RTTs, Ookla latency and Apple HTTP responsiveness probe different protocols, servers and behavior. They are labeled separately and are **not directly interchangeable**. The chart shows per-sequence RTTs with gaps and loss marks, colors by target and dashed loaded lines. Idle and loaded axes both start at elapsed zero for visual comparison.

Custom KPI colors are heuristic indicators, **not official classifications**: idle median good ≤30 / moderate ≤60 ms; idle P95 ≤50 / ≤100 ms; loaded P95 ≤75 / ≤150 ms; loss good 0% / moderate ≤1%; above moderate is poor. These thresholds do not rank providers or replace judgement.

Reasonable comparisons require similar router placement, Wi-Fi signal/band, times of day, other connected devices, background traffic, mobile network conditions, and test-server availability. A fast tariff can still have poor P95 latency or responsiveness.

## Excel column contract

One shared definition in `src/export/tsv.ts` produces **140 columns** in this order:

1. General (16): Date, Time, Provider, Tariff download Mbps, Tariff upload Mbps, Measurement duration seconds, Network interface, Connection type, Wi-Fi SSID, Wi-Fi RSSI dBm, Gateway, Ookla server ID, Ookla server name, networkQuality endpoint, Measurement status, Measurement warnings.
2. Ookla (9): Download Mbps, Upload Mbps, Idle latency ms, Idle jitter ms, Download latency ms, Download jitter ms, Upload latency ms, Upload jitter ms, Packet loss %.
3. Idle ping (45), then loaded ping (45): targets router, cloudflare, google; each has Packets sent, Packets received, Packets lost, Minimum ms, Average ms, Median ms, P95 ms, P99 ms, Maximum ms, Standard deviation ms, Packet loss %, Spikes above 50 ms, Spikes above 100 ms, Spikes above 200 ms, Maximum consecutive lost packets.
4. Comparison (12): same target order; Median latency increase ms, Average latency increase ms, P95 latency increase ms, Packet loss increase percentage points.
5. Apple networkQuality (13): Download Mbps, Upload Mbps, Idle latency ms, Idle responsiveness RPM, Loaded latency ms, Responsiveness RPM, Responsiveness classification, HTTP loaded latency ms, Download measurement accuracy, Upload measurement accuracy, Idle latency measurement accuracy, Responsiveness measurement accuracy, Test duration seconds.

Dates are DD.MM.YYYY and times HH:mm:ss in Europe/Vienna, including daylight saving. Numbers use decimal commas, no grouping/units, at most three decimals. Unavailable cells are empty. Text tabs/newlines/control characters become spaces; text beginning with optional whitespace and `=`, `+`, `-`, `@` is apostrophe-prefixed to prevent formula interpretation. Actual numeric negatives (e.g. RSSI/deltas) remain numeric. Header and data always use the same column definition. Paste into an Austrian/German-locale spreadsheet; import as tab-delimited text if Excel locale differs.

## Tests and verification

```sh
npm test
npm run check
npm run build
```

Automated tests use fixtures/mocks and no internet measurements or installed measurement tools. A temporary loopback HTTP server tests Host/Origin/token checks; restricted execution sandboxes may require localhost permission. Process tests use Node subprocesses. Coverage includes delayed/duplicate ping replies, loss streaks, percentiles/deviation/spikes, parser failures/missing metrics, server identity, unit conversion, comparisons, Excel column consistency/date/decimal/formula handling, config validation, cancellation, timeout/shutdown cleanup, concurrency and network-change invalidation. `npm run smoke` is separate and optional; it uses actual tools/network/data.

## Troubleshooting and limitations

- **Missing speedtest**: install the official tap above; remove conflicting unofficial `speedtest-cli` installations. Run `npm run doctor`.
- **Consent or initialization failures**: run `speedtest` interactively (without `--servers`) and review its prompts. No consent flag is added by the app. A working `--version` does not mean consent or server connectivity is ready.
- **No pinned server / server unavailable**: list servers, choose a reachable one, and save it. If changing it, establish a new comparison baseline for all providers.
- **networkQuality timeout/error**: check connectivity; increase its timeout in config if appropriate and record that methodology change. Watchdog failures retain raw output. No guessed metrics replace missing fields.
- **SSID/RSSI unavailable**: this is a macOS privacy/tool limitation, not necessarily a network fault. RSSI is attempted independently of SSID access; SSID can remain unavailable even when signal strength is displayed. For optional automatic SSID detection, run `npm run wifi:setup` and review the macOS permission prompt as described below. Otherwise verify the router manually. Tool classifications and accuracy indicators may also be absent in JSON on your OS version.
- **Clipboard unavailable/denied**: use the web selected-text fallback, or manually copy the printed CLI TSV. CLI clipboard failure exits nonzero while preserving the printed result.
- **Port in use**: stop the other process or change `port`. Only exact `localhost:<port>` and `127.0.0.1:<port>` hosts/origins are accepted. Mutating API requests also require a random process-lifetime token and JSON. No permissive CORS; no shell interpolation or arbitrary frontend commands.
- **Cancellation/disconnection**: cancel terminates measurement process groups with a kill fallback. Closing the page leaves the explicit test running; Ctrl+C shuts down the app. It does not stop unrelated apps or modify network settings.
- Only one measurement is permitted across web and CLI processes for this user. An ephemeral PID lock in the OS temporary directory prevents overlapping tests and recovers stale locks after a crash. It stores no measurement data.
- External Ookla and Apple tests necessarily contact their own services and may exchange ordinary measurement metadata under their policies. The local app adds no analytics or independent cloud service.

Command options were inspected locally on macOS 27.2.1, including official Ookla CLI 1.2.0.84 and the installed `networkQuality` help/man page. Raw tool schema compatibility is checked by required fields, with optional metrics left null. Relevant source documentation: [Apple responsiveness overview](https://developer.apple.com/videos/play/wwdc2021/10239/), the installed `man networkQuality`, and the official Ookla distribution’s `speedtest.md`.

## Local verification

A complete standard-methodology run succeeded on this Mac with the pinned, explicitly listed **Energie AG, Linz (73500)** server. Actual Ookla and Apple JSON fields, Mbps conversions, 140-column TSV output, decimal commas, valid/failed export gating and the macOS clipboard were checked. Sanitized tool-only responses are retained under `tests/fixtures/` for offline regression tests; these are development fixtures, not application measurement history. The UI's clipboard success/fallback and result-rendering logic are covered by automated tests. Browser visual verification requires available browser access.

The selected provider/tariff are manual labels. Verification runs use the configured Magenta 100/20 default; network detection does not independently prove the provider or tariff. Reconfirm the provider before using a test row in your comparison spreadsheet.

## Optional Wi-Fi name (SSID) detection

Recent macOS versions protect SSID access with Location Services authorization. RSSI can work while the name remains redacted. See [Apple Developer Technical Support’s explanation](https://developer.apple.com/forums/thread/732431).

An optional small native Swift helper calls Apple's CoreWLAN API to read only the current WLAN name on the routed interface. It does **not** read coordinates, start location updates, scan surrounding networks, keep a background service running, or send data anywhere. The main app remains Node/TypeScript; no npm dependency is added. Normal measurements never open permission dialogs automatically.

To enable the helper on this Mac:

```sh
npm run wifi:setup
```

This builds `dist/native/Internet Quality Monitor Wi-Fi.app` with Apple's Command Line Tools, applies a local ad-hoc signature, then opens Apple's Location Services prompt. Review it and grant access manually if you agree. The broad macOS permission is required for CoreWLAN's SSID API even though the helper does not request geographic coordinates. If Command Line Tools are missing, install them with `xcode-select --install` first. `npm run wifi:build` only builds the helper and never requests permission.

After approving, restart the Node app if it was running an older version, then click **Refresh network** or run `npm run doctor`. The helper is launched through macOS Launch Services (which applies its own permission) and queried before and after each measurement phase. A private FIFO pipe carries the short JSON reply in kernel memory; the helper writes no data file. The temporary pipe is removed after each query. The monitor records the detected SSID in measurement metadata and network-change checks. Denied, redacted, mismatched-interface or missing values stay null and retain an actionable warning. Provider/tariff labels are never used to guess the WLAN name.

If no permission prompt appears or access was denied, check **System Settings → Privacy & Security → Location Services → Internet Quality Monitor Wi-Fi**. The app must remain built in the same location; rebuilding/signing modified native code may require granting permission again. This is a local helper, not a distributed/notarized app. You can revoke its Location Services permission at any time; measurements continue with manual network verification.

## Measurement history and migration

Completed web and CLI runs are saved automatically, including unsuccessful and cancelled runs. The default `measurements/` folder is Git-ignored. Set `measurementsDirectory` in `config.json` to an absolute path or a path relative to the project. Place custom storage outside Git or add its path to your Git ignore rules. See `config.example.json` for a configuration without personal settings.

Files include the original timestamp, provider, tariff and a unique ID hash in their names. Writes publish a complete file atomically and refuse to overwrite an existing one. An unsupported or damaged JSON file appears as a warning in the history. You can filter by provider, tariff and status, open a result or delete it after confirmation.

Select **Date → Today** to show today's measurements. Set **From time (Vienna)** to include measurements starting at or after that time on each selected date. Use an **Export filtered** link to export the selection.

To migrate your Excel data:

1. Open **Measurement history → Import measurements**. Choose an XLSX workbook, semicolon CSV, TSV or JSON file. You can also paste Excel rows with the header row into the text box.
2. Select the worksheet if the workbook has several and choose **Preview import**. Check detected rows, dates, missing data, conflicts and unrecognized columns.
3. Choose **Confirm import** to save new rows. Duplicates, conflicting rows and invalid rows are skipped and never replace stored data.

The importer matches headers from the existing 140-column clipboard format. It preserves zeroes and available metrics. Excel dates and times are interpreted in Europe/Vienna. Times repeated by the autumn clock change use the earlier occurrence and show a warning. A time skipped by the spring clock change is rejected. Legacy tabular rows have no invented phase times, raw responses or ping samples. New ping samples record timestamp sources and share a time reference across the simultaneous targets. See the timing details below.

**Export all as JSON** downloads a versioned backup with complete stored results. To restore it, select it in the import dialog of a fresh installation. Individual JSON results use the same flow. Filtered exports use the visible filters. CSV uses the Excel metric mappings with extra metadata and aggregate fields, semicolons, decimal commas and UTF-8 BOM. Use JSON for lossless backup of stored data.

Storage is local and can include your WLAN name and gateway for comparison. Known credentials, tokens, device addresses and share links are stripped from tool output before storage and export. Keep the measurement directory and personal downloads out of Git. The included workbook fixture contains anonymous example data.

## Test all

The web app runs A1, Magenta and Drei in that order. Enable **Test all** by setting one Wi-Fi name and both tariff speeds for each provider. Put personal settings in the Git-ignored `config.local.json`. Its `providers` entries override the corresponding fields in `config.json`.

```json
{
  "providers": {
    "a1": {
      "expectedSsids": ["Example-A1"],
      "downloadMbps": 100,
      "uploadMbps": 20
    },
    "magenta": {
      "expectedSsids": ["Example-Magenta"],
      "downloadMbps": 100,
      "uploadMbps": 20
    },
    "drei": {
      "expectedSsids": ["Example-Drei"],
      "downloadMbps": 150,
      "uploadMbps": 30
    }
  }
}
```

Connect via Wi-Fi and enable SSID detection using `npm run wifi:setup`. Click **Test all** and confirm the three targets. macOS attempts to join each network using its saved credentials. If the switch cannot be verified, follow the prompt to change Wi-Fi in the macOS menu. The batch resumes once the routed connection matches, with a three-minute timeout. Each provider uses the same server and measurement settings. The batch stops at a failed measurement or if you cancel it. Completed runs are stored separately. At the end, the app attempts to reconnect to the starting network and displays instructions if macOS needs a manual switch.

## Ping timestamps and the Ookla window

Measurements marked `pingTimingVersion: 2` use the request and reply timestamps printed by native macOS `ping --apple-print-req --apple-time`. The app requests UTC output and combines each time of day with the matching UTC date, including sessions that cross midnight. Each phase has one shared `timeOrigin` for Router, Cloudflare and Google. Relative times use that origin, and absolute timestamps encode the same offsets at microsecond resolution. Ping supplies software timestamps near the send and reply handling events. These are not hardware capture times, and the difference can vary slightly from the original RTT. The RTT is preserved at the precision reported by ping. See [Apple's native ping source](https://github.com/apple-oss-distributions/network_cmds/blob/main/ping.tproj/ping.c).

The `sentTimeSource` and `receivedTimeSource` fields distinguish native timestamps from an observed stdout delivery time, a send estimate computed as receive time minus RTT, and unavailable timing. stdout may be buffered or delayed by scheduling, so a fallback marked `stdout-observed` can be late, and the derived send estimate inherits that uncertainty. The app falls back if the native timestamp is missing or if it detects a large divergence between wall time and the monotonic reference. A lost probe has a null send timestamp if no native send event is available. The chart preserves these gaps and does not place untimed losses on its time axis.

The loaded window starts immediately before launching Ookla and ends when Node observes the process exit. It includes setup and finalization. These are process boundaries on the shared monotonic clock and have normal process scheduling uncertainty. Only probes sent in the half-open interval **[start, end)** contribute to the existing top-level loaded `stats` and `samples`. In-window probes still count if their reply arrives after Ookla exits, provided the RTT is within the configured timeout. A probe without a precise send timestamp can still count if its neighboring native requests or session bounds put it entirely inside the window. Ambiguous probes remain in the session and are reported separately.

Each ping result now includes a `session` with its start/end times, all probe sequences, timeout-filtered session statistics and the native summary. Loaded results additionally include the common Ookla `window` and exclusion counts for probes before the start, at or after the end, and with unresolved membership. Each retained session sample records its membership. Raw output preserves duplicates and other diagnostics that do not count as additional probes. Native summary totals may differ from session totals because native ping can count replies above the configured app timeout. Session totals can also differ from loaded totals because probes outside the window remain visible only in the full session.

Existing measurement files are left untouched. JSON imports without the timing marker and legacy Excel rows remain supported. Historical charts identify the earlier timing as unreliable for correlating spikes across targets. Aggregate definitions and Excel/CSV columns remain unchanged and can be compared for the same settings. Small differences in loaded counts and aggregates are possible because older recordings classified boundary probes using stdout delivery times.

## Long-term Latency Monitor

The measurement mode selector offers **Quality Test** and **Long-term Latency Monitor**. The first uses the existing idle ping, pinned Ookla test with loaded ping, cooldown and Apple networkQuality phases. The second runs the existing three ping targets in parallel during normal work, meetings, games, streaming or quiet periods. It uses no bandwidth tests and shares the measurement lock with the Quality Test, CLI and Test all.

Select the provider and tariff, a duration of 5, 15, 30, 60 or 120 minutes, or **Until manually stopped**. Choose a 1, 2, 5 or 10 second ping interval, the initial activity and an optional note. The defaults are 30 minutes at 1 second. During a call, use **Mark connection issue** as soon as an interruption happens. The marker is recorded immediately. Choose its category or add a note afterward. Opening a marker shows the available ping samples within ten seconds of either side. Activity changes are timestamped, and editing a marker preserves its original time.

The monitor keeps running on the local server when you close or reload the page. Reopening the interface reconnects through SSE. **Stop & Save** finishes and saves the session. Cancellation is recorded as a cancelled session. Atomic checkpoints are written approximately once a minute when recording. Checkpoints write new samples, raw output and late-reply updates incrementally, then publish an atomic manifest. Writing a checkpoint does not stop ping. The final JSON consolidates the full session. On the next application startup, an interrupted session is recovered from the last checkpoint without automatically restarting its probes. Up to about a minute of samples and annotations after the most recent checkpoint may be unavailable after a crash.

The interface checks the local route, interface and SSID roughly every 30 seconds. When the optional Wi-Fi helper provides RSSI, those checks also sample RSSI without a Wi-Fi scan. Older helper builds use the OS signal report initially and approximately every five minutes. Run `npm run wifi:setup` to update the helper if desired. A tunnel interface on the default route is recorded as a VPN hint. Split-tunnel VPNs and changes between network checks may be missed. Network changes create attribution periods and are flagged in the chart. The provider and tariff describe the original selection, while periods marked changed or unknown indicate uncertain attribution. If the gateway changes, the old router segment is preserved and a new one begins. External targets continue when possible. A large server heartbeat gap is recorded as possible sleep or a stall. Probes sent in the inferred gap, unresolved probes at process shutdown, and local process errors are distinguished from network loss. Short sleep or brief changes between checks may not be detectable.

The chart draws individual points for short windows and bounds longer views by keeping peak latency and loss markers in each time bucket. Exact analysis uses the full JSON samples. The native `sequence` is 16-bit and wraps. New sessions include a `segmentId` per process and an unwrapped `sequenceIndex` per sample. Use `sentAt` or `timeSeconds` on the shared monitoring clock to compare targets. Equal sequence numbers across processes do not identify simultaneous probes. Loss percentage divides qualifying losses by eligible transmitted probes. Spike percentages divide qualifying replies above each threshold by all eligible replies. The hourly spike rate uses replies above 50 ms; all hourly rates divide by elapsed session hours. The longest loss period is an estimate based on the longest consecutive eligible loss streak times the configured interval. The raw output also includes diagnostic lines and any post-stop probes from the short reply drain.

Continuous ICMP can influence mobile network power saving. Try a longer interval to study that behavior. Router and public ICMP probes measure those particular paths, not application-specific servers such as Microsoft Teams. Use markers to correlate observed latency or loss with your experience.

Both measurement types share **Measurement History** and support filtering, deletion and a mixed JSON backup that can be imported again. The monitor has a separate Excel-compatible aggregated CSV with its own metrics. The quality CSV and TSV retain their existing columns. Use JSON for timestamps, network changes, original sample sequences, raw ping output and notes. Monitoring collects probe metrics and your annotations only.

### Continuous probes and coverage

New sessions use `monitoringMethodologyVersion: 2`. Earlier versions deliberately rotated native ping about every five minutes (300 probes at a one-second interval) to bound command output and avoid sequence wraparound. That rotation could leave gaps while a process drained and waited for the next monitor update. New sessions normally keep one native process per target. A failed process is retried independently with short, bounded backoff. A gateway or interface change can require a new router process. These restarts keep their own segment IDs and reuse the monitoring clock.

Raw native output is collected incrementally and kept with the samples for export. The live chart sends bounded data over SSE and breaks the plotted line at process boundaries and detected sleep gaps. Exact live aggregates refresh about every 15 seconds. **Stop & Save** waits for the configured response timeout and keeps replies to pre-stop probes. Later probes from the drain remain in raw data and are excluded from loss and coverage.

The JSON `gaps` list records per-target unmonitored time and reasons, including restarts, process failures, route changes and detected sleep. `coverage` reports elapsed, monitored and unmonitored seconds, coverage percentage and restart counts per target and for the session. Overall monitored time is the intersection of the three target timelines. Coverage is estimated from eligible send timestamps and the configured interval, with a small tolerance for native scheduling jitter. A transmitted probe can contribute to coverage even when its reply is lost. Time without a verified probe is neither a success nor packet loss. Sleep and brief routing changes remain best-effort detections. Historical measurements retain their original format and values.

## Parallel Monitoring (macOS, IPv4)

Connect each ISP directly to a different Mac interface, such as Wi-Fi for one and Ethernet for the other. In **Measurement mode → Parallel Monitoring**, refresh interfaces and add a session for each provider. Choose the interface, verify the displayed gateway and WAN address, and choose a tariff, interval, duration and activity. Use **Start configured sessions** for a synchronized start or **Start session** for an individual start. Each card includes its own **Stop & Save**, activity and issue controls. **Stop all & save** ends the group. An untimed session continues until stopped. Keep the Mac awake for overnight monitoring. After a sleep, the monitor identifies detectable gaps.

**Interface and provider attribution.** The app discovers devices with `ifconfig` and `networksetup`, and requires both external IPv4 targets and their common gateway to resolve through `route -n get -ifscope` on the selected interface. Every native ping, including the gateway ping and all retries, uses macOS `ping -b <interface>` to bind the sending socket. The app leaves the macOS routing table and service order alone. There is one active session per interface, with up to four running at once. The existing shared measurement lock excludes Quality Test, Test all, and CLI measurement while parallel probes are active.

An interface-bound HTTPS request to `api.ipify.org` measures external reachability and the apparent public IPv4 when available. It disables curl configuration and proxy use. DNS uses the system resolver, and a failed HTTPS check is evidence about that endpoint only. A failed echo lookup keeps the last observed WAN address for change detection. Routing, link, address, SSID and signal observations are checked roughly every 15 seconds. Wi-Fi SSID/RSSI depend on macOS and the optional Wi-Fi helper. Provider labels are user assignments. When routing can no longer be verified, probes pause and the session stays open. If a previously known Wi-Fi SSID changes or becomes unavailable, probes pause until it is visible again and samples since the previous check are flagged and excluded. OS-level network changes that occur and revert between observations can go undetected. Using two connections with identical address ranges, policy VPN routes or unavailable SSIDs can limit attribution.

**Availability.** The common chart uses absolute timestamps and can show only the shared time interval. Lateness past the configured timeout counts as loss on a sent probe. A reply from either external target indicates observed availability. An outage requires overlapping losses across both external targets for at least 1.5 times the configured interval. This allows for the independent sending schedules and excludes isolated lost packets. The gateway's observations distinguish external-only loss, loss including the gateway and loss with insufficient gateway evidence. ICMP alone cannot identify the cause. The spikes column uses RTT above 50 ms. Availability divides observed available time by available time plus confirmed outage time. Gaps, unresolved probes and insufficient evidence are outside that denominator. Concurrent duration requires a confirmed outage on another compared session. Exclusive duration requires every other compared session to have observed availability at that time. The table shows counts and durations of those stretches. Wi-Fi or mesh latency and wired latency reflect different local paths.

**History and backup.** Each session is saved independently using existing monitor checkpoints with methodology version 3. **Open comparison** in Measurement history opens all saved sessions that share its Group ID. **Export saved group as JSON** includes the selected group's saved records with original samples, network observations, events and outage intervals. Availability `start` and `end` values are seconds relative to the record's ISO 8601 `metadata.startedAt`. Interface, local IPv4, observed public IPv4, gateway and SSID are included when available. Existing JSON imports and single-provider monitoring continue to use their existing formats. Displayed charts and detail lists use a bounded subset of the full export.

**Manual integration test with two ISPs**

1. Refresh interfaces, confirm the two scoped gateways and expected WAN addresses, then start both sessions at a 1-second interval. Check all six target streams and the shared chart.
2. Interrupt one ISP at its WAN side while leaving the Mac's local link connected. Check that the other session continues, the affected session marks external-only loss when its gateway replies, and recovery closes the outage. Test gateway loss separately and check the gateway classification. If sends fail locally, check for a measurement gap and process events.
3. Disconnect and reconnect one of the Mac interfaces. Check for link and route events, missing measurement coverage during disconnection and recovery on the same interface. If the public IP changes afterward, check that a change appears only after a new successful HTTPS observation.
4. Stop the first session and verify that samples keep arriving in the second. Stop the remainder with **Stop all & save**. Open the saved comparison, select the overlapping interval, export the group, and restore it into an empty measurement directory. Test all and Quality Test should be blocked while parallel monitoring is active and available afterward.
