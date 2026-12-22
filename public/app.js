const $ = (id) => document.getElementById(id);
const escapeHtml = (value) =>
  String(value ?? "—").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const fmt = (n, d = 2) =>
  typeof n === "number" && Number.isFinite(n)
    ? n.toLocaleString("de-AT", { maximumFractionDigits: d })
    : "—";
let config,
  token,
  provider = "magenta",
  network = null,
  result = null,
  running = false,
  toolsReady = false,
  stream,
  toastTimer;
let speedMeasurementId = null,
  liveSpeeds = {};
const phaseNames = [
  "Idle ping measurements",
  "Ookla + loaded ping",
  "Cooldown",
  "Apple networkQuality",
  "Result preparation",
];
const time = (seconds) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
function notice(message = "") {
  $("notice").textContent = message;
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 3000);
}
async function api(path, body) {
  const response = await fetch(
    `/api/${path}`,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Monitor-Token": token,
          },
          body: JSON.stringify(body),
        },
  );
  if (!response.ok) {
    const error = await response
      .json()
      .catch(() => ({ error: response.statusText }));
    throw new Error(error.error);
  }
  return response;
}
function setProvider(value) {
  provider = value;
  document
    .querySelectorAll("[data-provider]")
    .forEach((button) =>
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.provider === value),
      ),
    );
  $("download").value = config.providers[value].downloadMbps ?? "";
  $("upload").value = config.providers[value].uploadMbps ?? "";
  ssidWarning();
}
function ssidWarning() {
  const expected = config?.providers[provider]?.expectedSsids ?? [];
  const mismatch =
    !batch?.active &&
    network?.ssid &&
    expected.length &&
    !expected.includes(network.ssid);
  $("ssid-warning").hidden = !mismatch;
  $("ssid-warning").textContent = mismatch
    ? `Network warning: “${network.ssid}” does not match the configured SSIDs for ${config.providers[provider].label}. Verify your router before starting.`
    : "";
  return Boolean(mismatch);
}
function showNetwork(value) {
  network = value;
  const cells = [
    ["Interface", value?.interface],
    ["Gateway", value?.gateway],
    ["Wi-Fi SSID", value?.ssid],
    ["Connection", value?.connectionType],
    [
      "Wi-Fi RSSI",
      value?.rssiDbm == null ? "Unavailable" : `${value.rssiDbm} dBm`,
    ],
    ["Ookla server", config.speedtest.serverId ?? "Select a server"],
  ];
  $("network").innerHTML = cells
    .map(
      ([label, value]) =>
        `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value ?? "Unavailable")}</dd></div>`,
    )
    .join("");
  ssidWarning();
}
function serverConfig() {
  const id = config.speedtest.serverId;
  $("server-id").value = id ?? "";
  $("server-summary").textContent = id
    ? `Pinned to #${id}`
    : "Required before measuring";
  $("server-setup").open = !id;
  showNetwork(network);
  controls();
}
let batch = null;
const batchOrder = ["a1", "magenta", "drei"];
function showBatch(status) {
  const finished = batch?.active && !status?.active;
  batch = status;
  // The last measured WLAN may differ from the WLAN restored by the batch.
  if (finished) showNetwork(null);
  else ssidWarning();
  const message = $("batch-status");
  message.hidden = !status;
  message.textContent = status
    ? (status.active && status.step
        ? `${status.step}/${status.total} · `
        : "") + status.message
    : "";
  controls();
}

function controls() {
  const busy = running || batch?.active || monitorActive || monitorBusy || parallelStatus.active || parallelBusy;
  const canStart = !busy && toolsReady && config?.speedtest.serverId;
  document
    .querySelectorAll(
      "[data-provider],#download,#upload,#save-server,#list-servers,#server-id,#refresh",
    )
    .forEach((el) => (el.disabled = Boolean(busy)));
  $("start").disabled = !canStart;
  $("start").hidden = Boolean(busy || isMonitorMode());
  $("test-all").hidden = Boolean(busy || isMonitorMode());
  $("test-all").disabled =
    !canStart ||
    !batchOrder.every((id) => {
      const plan = config?.providers[id];
      return (
        plan?.expectedSsids.length === 1 &&
        plan.downloadMbps != null &&
        plan.uploadMbps != null
      );
    });
  $("cancel").hidden = !busy || monitorActive || monitorBusy;
  $("cancel").disabled = batch?.stage === "restoring";
  $("cancel").textContent = batch?.active
    ? "Cancel Test all"
    : "Cancel measurement";
  $("copy-row").disabled = !(
    result?.validity.valid && result.validity.status === "successful"
  );
  $("copy-json").disabled = !result;
  $("copy-incomplete").hidden = result?.validity.status !== "incomplete";
  syncMonitorControls();
  syncParallelControls();
}
async function inspect() {
  try {
    $("refresh").disabled = true;
    const data = await (await api("inspect", {})).json();
    toolsReady = data.tools.ready;
    showNetwork(data.network);
    const issues = [...data.tools.issues, ...data.network.warnings];
    $("tool-issues").hidden = !issues.length;
    $("tool-issues").textContent = issues.join("\n");
    controls();
  } catch (e) {
    notice(e.message);
    $("refresh").disabled = false;
  }
}
function showPhases() {
  const phases =
    result?.phases ?? phaseNames.map((label) => ({ label, status: "pending" }));
  $("phases").innerHTML = phases
    .map(
      (p, i) =>
        `<li class="phase ${p.status}"><span class="phase-number">${p.status === "completed" ? "✓" : i + 1}</span><strong>${escapeHtml(phaseNames[i])}</strong><small>${escapeHtml(p.status)}</small></li>`,
    )
    .join("");
  $("state-badge").textContent = result?.validity.status ?? "Ready";
  $("state-badge").className = `badge ${result?.validity.status ?? ""}`;
  updateClock();
}
function updateClock() {
  if (!result) return;
  if (result.validity.status !== "running" && !result.metadata.endedAt) {
    $("elapsed").textContent =
      result.metadata.durationSeconds == null
        ? "Duration unavailable"
        : `Total ${time(result.metadata.durationSeconds)}`;
    return;
  }
  const now = result.metadata.endedAt
    ? Date.parse(result.metadata.endedAt)
    : Date.now();
  const phase =
    result.phases.find((p) => p.status === "running") ??
    [...result.phases].reverse().find((p) => p.startedAt);
  $("elapsed").textContent =
    `Total ${time((now - Date.parse(result.metadata.startedAt)) / 1000)} · Phase ${time(phase?.startedAt ? ((phase.endedAt ? Date.parse(phase.endedAt) : now) - Date.parse(phase.startedAt)) / 1000 : 0)}`;
}
function quality(n, good, moderate) {
  return n == null
    ? ""
    : n <= good
      ? "good"
      : n <= moderate
        ? "moderate"
        : "poor";
}
function showKpis() {
  const idle = result?.idlePing.find((p) => p.id === "cloudflare")?.stats,
    loaded = result?.loadedPing.find((p) => p.id === "cloudflare")?.stats,
    nq = result?.networkQuality,
    o = result?.ookla;
  const cards = [
    [
      "Download speed",
      o?.downloadMbps,
      "Mbps",
      "Ookla · configured server",
      "",
    ],
    ["Upload speed", o?.uploadMbps, "Mbps", "Ookla · configured server", ""],
    [
      "Idle ping median",
      idle?.medianMs,
      "ms",
      "ICMP · Cloudflare 1.1.1.1",
      quality(idle?.medianMs, 30, 60),
    ],
    [
      "Idle ping P95",
      idle?.p95Ms,
      "ms",
      "ICMP · Cloudflare 1.1.1.1",
      quality(idle?.p95Ms, 50, 100),
    ],
    [
      "Loaded ping P95",
      loaded?.p95Ms,
      "ms",
      "ICMP · Cloudflare · full Ookla interval",
      quality(loaded?.p95Ms, 75, 150),
    ],
    [
      "Idle packet loss",
      idle?.lossPercent,
      "%",
      "ICMP · Cloudflare 1.1.1.1",
      quality(idle?.lossPercent, 0, 1),
    ],
    [
      "Responsiveness",
      nq?.responsivenessRpm,
      "RPM",
      "Apple networkQuality · simultaneous load",
      "",
    ],
    [
      "Loaded responsiveness",
      nq?.loadedLatencyMs,
      "ms",
      "Apple networkQuality · 60,000 ÷ RPM",
      "",
    ],
  ];
  $("kpis").innerHTML = cards
    .map(
      ([label, value, unit, source, rating]) =>
        `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-value ${rating}">${fmt(value)}<small>${unit}</small></div><div class="kpi-source">${source}</div></div>`,
    )
    .join("");
}
const pingColumns = [
  ["sent", "Sent"],
  ["received", "Received"],
  ["lost", "Lost"],
  ["lossPercent", "Loss %"],
  ["minMs", "Min ms"],
  ["averageMs", "Avg ms"],
  ["medianMs", "Median ms"],
  ["p95Ms", "P95 ms"],
  ["p99Ms", "P99 ms"],
  ["maxMs", "Max ms"],
  ["stddevMs", "SD ms"],
  ["spikes50", ">50 ms"],
  ["spikes100", ">100 ms"],
  ["spikes200", ">200 ms"],
  ["maxConsecutiveLoss", "Max loss streak"],
];
function pingTable(values) {
  return `<div class="table-scroll"><table><thead><tr><th>Target</th>${pingColumns.map((c) => `<th>${c[1]}</th>`).join("")}</tr></thead><tbody>${values.map((p) => `<tr><td>${escapeHtml(p.id)} · ${escapeHtml(p.host)}</td>${pingColumns.map(([key]) => `<td>${fmt(p.stats[key])}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function metricGrid(obj, skip = []) {
  return `<dl class="metric-grid">${Object.entries(obj ?? {})
    .filter(
      ([key]) =>
        !["raw", "derived", "protocols"].includes(key) && !skip.includes(key),
    )
    .map(
      ([key, value]) =>
        `<div><dt>${escapeHtml(key.replace(/([a-z])([A-Z])/g, "$1 $2"))}</dt><dd>${escapeHtml(typeof value === "number" ? fmt(value) : value)}</dd></div>`,
    )
    .join("")}</dl>`;
}
function detail(title, content, open = false) {
  return `<details class="panel" ${open ? "open" : ""}><summary>${escapeHtml(title)}</summary>${content}</details>`;
}
function loadedWindowDetails(results) {
  const available = results.filter((p) => p.session && p.window);
  if (!available.length) return "";
  return `<div class="table-scroll"><table><thead><tr>
    <th>Target</th><th>Session sent</th><th>Session received within timeout</th><th>Session loss %</th>
    <th>Native sent / received</th><th>Excluded before / after / unknown</th>
  </tr></thead><tbody>${available
    .map((p) => {
      const { session, window } = p;
      const excluded = window.excluded;
      return `<tr><td>${escapeHtml(p.id)}</td><td>${fmt(session.stats.sent)}</td>
      <td>${fmt(session.stats.received)}</td><td>${fmt(session.stats.lossPercent)}</td>
      <td>${fmt(session.nativeSummary?.sent)} / ${fmt(session.nativeSummary?.received)}</td>
      <td>${fmt(excluded.beforeStart)} / ${fmt(excluded.atOrAfterEnd)} / ${fmt(excluded.unknownSendTime)}</td></tr>`;
    })
    .join("")}</tbody></table></div>`;
}

function showDetails() {
  if (!result) {
    $("details").innerHTML = "";
    return;
  }
  const r = result;
  let html = detail(
    "Network information",
    metricGrid(r.network, ["warnings"]) +
      `<p class="small-note">Selected provider: ${escapeHtml(r.metadata.provider)} · macOS ${escapeHtml(r.metadata.macOSVersion)}. ${r.provenance ? "Imported aggregates. Original phase checks and ping samples are unavailable." : "Network checked before and after each phase. SSID and RSSI may be unavailable due to macOS privacy restrictions."}</p>`,
  );
  html += detail("Idle ping", pingTable(r.idlePing), true);
  html += detail(
    "Ookla Speedtest",
    r.ookla
      ? metricGrid(r.ookla)
      : "<p>No complete Ookla result available.</p>",
  );
  html += detail(
    "Loaded ping",
    pingTable(r.loadedPing) +
      `<p class="small-note">Only probes sent during Ookla execution contribute to the table above. The full session includes probes outside that window.</p>` +
      loadedWindowDetails(r.loadedPing),
  );
  if (r.comparisons.length)
    html += detail(
      "Idle versus loaded",
      `<div class="table-scroll"><table><thead><tr><th>Target</th><th>Median Δ ms</th><th>Average Δ ms</th><th>P95 Δ ms</th><th>Loss Δ percentage points</th></tr></thead><tbody>${r.comparisons.map((p) => `<tr><td>${escapeHtml(p.id)}</td><td>${fmt(p.medianIncreaseMs)}</td><td>${fmt(p.averageIncreaseMs)}</td><td>${fmt(p.p95IncreaseMs)}</td><td>${fmt(p.lossIncreasePoints)}</td></tr>`).join("")}</tbody></table></div>`,
    );
  html += detail(
    "Apple networkQuality",
    r.networkQuality
      ? metricGrid(r.networkQuality) +
          `<ul>${r.networkQuality.derived.map((d) => `<li>${escapeHtml(d)}</li>`).join("")}</ul>`
      : "<p>No complete Apple result available.</p>",
  );
  html += detail(
    `Measurement warnings${r.errors.length ? " and errors" : ""}`,
    `<ul>${r.errors.map((e) => `<li class="error-text">${escapeHtml(e)}</li>`).join("")}${r.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul><p class="small-note">Custom visual thresholds (not official tool classifications): idle median good ≤30 / moderate ≤60 ms; idle P95 ≤50 / ≤100 ms; loaded P95 ≤75 / ≤150 ms; loss good 0% / moderate ≤1%. Percentiles use linear interpolation; standard deviation uses the population formula.</p>`,
    true,
  );
  $("details").innerHTML = html;
}
function chart() {
  const series = [];
  for (const [mode, key] of [
    ["idle", "idlePing"],
    ["loaded", "loadedPing"],
  ])
    for (const p of result?.[key] ?? []) series.push({ ...p, mode });
  const timingIsCurrent = result?.pingTimingVersion === 2;
  const allSamples = series.flatMap((s) => s.samples);
  const samples = allSamples.filter((s) => Number.isFinite(s.timeSeconds));
  const note = $("chart-timing");
  note.textContent = !allSamples.length
    ? "Individual ping timestamps are unavailable for this measurement."
    : timingIsCurrent
      ? "Probe send times share a clock within each phase. Losses with unavailable send times contribute to the statistics and have no chart position."
      : "Historical chart uses legacy timings. Output buffering may have shifted timestamps, so use care when comparing spike timing across targets.";
  const values = samples.flatMap((s) =>
    s.latencyMs === null ? [] : [s.latencyMs],
  );
  if (!samples.length) {
    $("latency-chart").innerHTML =
      '<text x="500" y="110" text-anchor="middle">No individual ping samples available</text>';
    return;
  }
  $("latency-chart").innerHTML = "";
  const minX = Math.min(0, ...samples.map((s) => s.timeSeconds)),
    maxX = Math.max(1, ...samples.map((s) => s.timeSeconds)),
    maxY = Math.max(10, ...values) * 1.12,
    x = (t) => 48 + ((t - minX) / (maxX - minX)) * 934,
    y = (v) => 182 - (v / maxY) * 160;
  let svg = "";
  for (let i = 0; i < 5; i++) {
    const value = (maxY * i) / 4,
      yy = y(value);
    svg += `<line x1="48" x2="982" y1="${yy}" y2="${yy}"/><text x="37" y="${yy + 4}" text-anchor="end">${fmt(value, 0)}</text>`;
  }
  for (let i = 0; i < 5; i++) {
    const value = minX + ((maxX - minX) * i) / 4;
    svg += `<text x="${x(value)}" y="204" text-anchor="middle">${fmt(value, 0)}s</text>`;
  }
  svg += '<text x="10" y="14">ms</text>';
  const colors = {
    router: "#32857c",
    cloudflare: "#5277df",
    google: "#c0803b",
  };
  for (const s of series) {
    let path = "",
      previous = false;
    for (const p of s.samples) {
      if (!Number.isFinite(p.timeSeconds)) {
        previous = false;
        continue;
      }
      if (p.latencyMs === null) {
        previous = false;
        svg += `<path d="M${x(p.timeSeconds) - 2} 186 l4 4 m0 -4 l-4 4" stroke="${colors[s.id]}" opacity=".55"><title>${escapeHtml(s.id)} ${s.mode}: lost sequence ${p.sequence}</title></path>`;
        continue;
      }
      path += `${previous ? "L" : "M"}${x(p.timeSeconds)},${y(p.latencyMs)} `;
      previous = true;
    }
    svg += `<path d="${path}" fill="none" stroke="${colors[s.id]}" stroke-width="1.7" ${s.mode === "loaded" ? 'stroke-dasharray="5 4"' : ""}/>`;
    for (const p of s.samples)
      if (p.latencyMs !== null && Number.isFinite(p.timeSeconds))
        svg += `<circle cx="${x(p.timeSeconds)}" cy="${y(p.latencyMs)}" r="2" fill="${colors[s.id]}"><title>${escapeHtml(s.id)} ${s.mode}: ${fmt(p.latencyMs)} ms, ${fmt(p.timeSeconds)}s</title></circle>`;
  }
  $("latency-chart").innerHTML = svg;
}
function render(progress) {
  result = progress.result;
  if (!result) return;
  if (speedMeasurementId !== result.metadata.id) {
    speedMeasurementId = result.metadata.id;
    liveSpeeds = {};
  }
  if (progress.live?.downloadMbps != null)
    liveSpeeds.downloadMbps = progress.live.downloadMbps;
  if (progress.live?.uploadMbps != null)
    liveSpeeds.uploadMbps = progress.live.uploadMbps;
  const speedPhase =
    result.phases.find((p) => p.id === "speedtest")?.status === "running";
  $("live-speeds").hidden = !speedPhase || !Object.keys(liveSpeeds).length;
  $("live-speeds").textContent =
    `Ookla live · Download ${fmt(liveSpeeds.downloadMbps)} Mbps · Upload ${fmt(liveSpeeds.uploadMbps)} Mbps · provisional`;
  running = result.validity.status === "running";
  showPhases();
  showKpis();
  controls();
  if (
    !historicalId &&
    result.network &&
    (!network || (batch?.active && network.ssid !== result.network.ssid))
  )
    showNetwork(result.network);
  const m = result.metadata;
  $("result-meta").textContent =
    `${config.providers[m.provider].label} · ${fmt(m.tariffDownloadMbps)}/${fmt(m.tariffUploadMbps)} Mbps · ${new Date(m.startedAt).toLocaleString("de-AT", { timeZone: "Europe/Vienna" })} · ${result.validity.status}`;
  if (progress.live?.stats) {
    const l = progress.live;
    $("live").textContent =
      `${l.mode} · ${l.target} — ${l.stats.received}/${l.stats.sent} replies · median ${fmt(l.stats.medianMs)} ms · P95 ${fmt(l.stats.p95Ms)} ms · loss ${fmt(l.stats.lossPercent)}%`;
  } else
    $("live").textContent = running
      ? (result.phases.find((p) => p.status === "running")?.label ??
        "Checking tools and network…")
      : result.validity.status === "successful"
        ? "Measurement complete. Review your results or open measurement history."
        : `Measurement ${result.validity.status}. Inspect warnings and raw JSON for details.`;
  if (!running) {
    showDetails();
    chart();
  } else if (result.phases.find((p) => p.id === "idle")?.status === "running") {
    $("details").innerHTML = "";
    $("latency-chart").innerHTML =
      '<text x="500" y="110" text-anchor="middle">Collecting ping samples…</text>';
  }
}
async function copy(value, label) {
  try {
    if (!navigator.clipboard?.writeText)
      throw new Error("Clipboard API unavailable");
    await navigator.clipboard.writeText(value);
    toast(`${label} copied`);
  } catch (e) {
    $("fallback-reason").textContent =
      `${e.message}. Select the text and press ⌘C.`;
    $("fallback-text").value = value;
    $("clipboard-fallback").showModal();
    $("fallback-text").focus();
    $("fallback-text").select();
  }
}
function action(id, fn) {
  $(id).addEventListener("click", () =>
    Promise.resolve()
      .then(fn)
      .catch((e) => notice(e.message)),
  );
}
action("refresh", inspect);
action("list-servers", async () => {
  const data = await (await api("servers", {})).json();
  $("server-list").textContent = data.output;
  $("server-list").hidden = false;
});
action("save-server", async () => {
  const data = await (
    await api("server", { serverId: Number($("server-id").value) })
  ).json();
  config = data.config;
  serverConfig();
  toast("Server configuration saved");
});
action("start", async () => {
  notice();
  if (!$("download").reportValidity() || !$("upload").reportValidity()) return;
  const mismatch = ssidWarning();
  if (
    mismatch &&
    !confirm(
      $("ssid-warning").textContent + "\nStart with this network anyway?",
    )
  )
    return;
  await api("start", {
    provider,
    downloadMbps: $("download").value ? Number($("download").value) : null,
    uploadMbps: $("upload").value ? Number($("upload").value) : null,
    confirmSsidMismatch: mismatch,
  });
  running = true;
  controls();
});
action("test-all", async () => {
  const steps = batchOrder.map((id) => {
    const plan = config.providers[id];
    return `${plan.label} ${plan.downloadMbps}/${plan.uploadMbps} Mbps · ${plan.expectedSsids[0]}`;
  });
  if (
    !confirm(
      "Run these three measurements? Your Mac will switch Wi-Fi networks.\n\n" +
        steps.join("\n"),
    )
  )
    return;
  notice();
  const response = await (await api("batch/start", {})).json();
  historicalId = null;
  if (!batch?.active) showBatch(response.batch);
});
action("cancel", async () => {
  await api("cancel", {});
  $("cancel").disabled = true;
  setTimeout(controls, 1000);
});
action("copy-headers", async () =>
  copy(await (await api("export/headers")).text(), "Excel headers"),
);
action("copy-row", async () =>
  copy(
    await (await api("export/row", { id: historicalId })).text(),
    "Excel row",
  ),
);
action("copy-json", async () =>
  copy(
    JSON.stringify(
      await (
        await api(
          historicalId
            ? "history/record?id=" + encodeURIComponent(historicalId)
            : "export/json",
        )
      ).json(),
      null,
      2,
    ),
    "Raw JSON",
  ),
);
action("copy-incomplete", async () => {
  if (
    confirm(
      "This measurement is incomplete. Missing values will be empty and the row will be marked incomplete. Export it anyway?",
    )
  )
    await copy(
      await (
        await api("export/row", { allowIncomplete: true, id: historicalId })
      ).text(),
      "Incomplete Excel row",
    );
});
document
  .querySelectorAll("[data-provider]")
  .forEach((button) =>
    button.addEventListener("click", () =>
      setProvider(button.dataset.provider),
    ),
  );
let historicalId = null;
let historyGeneration = 0;
let previewId;
let previewGeneration = 0;
const historyDate = (value) =>
  value
    ? new Date(value).toLocaleString("de-AT", { timeZone: "Europe/Vienna" })
    : "—";
const historyFilters = ["provider", "tariff", "status", "type", "date", "fromTime"];

async function loadHistory() {
  const generation = ++historyGeneration;
  const query = new URLSearchParams();
  for (const key of historyFilters) {
    if ($("history-" + key).value) query.set(key, $("history-" + key).value);
  }
  $("download-filtered-json").href = "/api/history/download/json?" + query;
  $("download-filtered-csv").href = "/api/history/download/csv?" + query;
  $("download-filtered-latency").href =
    "/api/history/download/latency-csv?" + query;
  const data = await (await api("history?" + query)).json();
  if (generation !== historyGeneration) return;
  const select = $("history-tariff");
  const selected = select.value;
  select.replaceChildren(
    new Option("All tariffs", ""),
    ...data.tariffs.map(
      (value) => new Option(value === "/" ? "Unknown tariff" : value, value),
    ),
  );
  select.value = data.tariffs.includes(selected) ? selected : "";
  $("history-message").textContent = [
    `${data.rows.length} measurements`,
    ...data.warnings,
  ].join("\n");
  $("history-rows").replaceChildren(
    ...data.rows.map((row) => {
      const tr = document.createElement("tr");
      for (const value of [
        historyDate(row.startedAt),
        config.providers[row.provider]?.label ?? row.provider,
        row.tariff,
        row.source ? `${row.status} · ${row.source}` : row.status,
        row.type === "latency-monitor"
          ? row.networkChanged
            ? "Latency Monitor · Network changed"
            : "Latency Monitor"
          : "Quality Test",
        row.duration == null ? "—" : time(row.duration),
        row.activity ?? "—",
        ...[
          "download",
          "upload",
          "median",
          "p95",
          "p99",
          "loadedP95",
          "loss",
          "spikes",
          "issues",
          "rpm",
        ].map((key) => fmt(row[key])),
      ])
        tr.insertCell().textContent = value;
      const actions = tr.insertCell();
      actions.className = "history-row-actions";
      const recordUrl = "history/record?id=" + encodeURIComponent(row.id);
      const open = document.createElement("button");
      open.textContent = row.groupId ? "Open comparison" : "Open";
      open.className = "secondary";
      open.onclick = async () => {
        try {
          if (row.groupId) {
            if (running || batch?.active || monitorActive)
              throw new Error("Wait for the current measurement to finish.");
            await openParallelHistory(row.groupId);
            return;
          }
          if (running || batch?.active || monitorActive || parallelStatus.active)
            throw new Error("Wait for the current measurement to finish.");
          if (row.type === "latency-monitor") {
            await openMonitorHistory(row.id);
            $("monitor-title").scrollIntoView();
            return;
          }
          const saved = await (await api(recordUrl)).json();
          if (running || batch?.active || monitorActive) return;
          monitorHistoryId = null;
          $("measurement-mode").value = "quality-test";
          historicalId = row.id;
          render({ result: saved });
          $("results-title").scrollIntoView();
        } catch (error) {
          notice(error.message);
        }
      };
      const download = document.createElement("a");
      download.textContent = "Export as JSON";
      download.className = "secondary history-row-download";
      download.href = "/api/" + recordUrl;
      const startedAt = new Date(row.startedAt).toISOString().replaceAll(":", "-");
      download.download = `measurement-${row.provider}-${startedAt}.json`;
      const remove = document.createElement("button");
      remove.textContent = "Delete";
      remove.className = "secondary";
      remove.onclick = async () => {
        if (
          !confirm(
            `Permanently delete the measurement from ${historyDate(row.startedAt)}?`,
          )
        )
          return;
        try {
          await api("history/delete", { id: row.id });
          if (row.groupId && parallelSaved === row.groupId) await updateParallel();
          if (monitorHistoryId === row.id) {
            monitorHistoryId = null;
            showMonitor(null);
          }
          if (historicalId === row.id) {
            historicalId = null;
            const state = await (await api("state")).json();
            if (state.result && state.result.metadata.id !== row.id)
              render({ result: state.result });
            else {
              result = null;
              showPhases();
              showDetails();
              showKpis();
              chart();
              controls();
              $("result-meta").textContent =
                "Select a measurement to view its results.";
            }
          }
          await loadHistory();
        } catch (error) {
          notice(error.message);
        }
      };
      actions.append(open, download, remove);
      return tr;
    }),
  );
}

async function clearPreview() {
  previewGeneration++;
  const id = previewId;
  previewId = undefined;
  $("import-confirm").disabled = true;
  if (id) await api("history/import/cancel", { id });
}

action("import-open", () => $("history-import").showModal());
action("import-cancel", () => $("history-import").close());
$("history-import").addEventListener("close", () =>
  clearPreview().catch((error) => notice(error.message)),
);
for (const name of historyFilters)
  $("history-" + name).addEventListener("change", () =>
    loadHistory().catch((error) => notice(error.message)),
  );
for (const name of ["file", "text", "sheet"]) {
  $("import-" + name).addEventListener(
    name === "text" ? "input" : "change",
    () => {
      if (name === "file") {
        $("import-sheet").replaceChildren();
        $("import-sheet").parentElement.hidden = true;
      }
      $("import-rows").replaceChildren();
      $("import-message").textContent = "";
      void clearPreview().catch((error) => notice(error.message));
    },
  );
}
action("import-preview", async () => {
  await clearPreview();
  const generation = previewGeneration;
  const file = $("import-file").files[0];
  const body = { filename: file?.name, sheet: $("import-sheet").value };
  if (file?.name.toLowerCase().endsWith(".xlsx")) {
    body.base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(",")[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  } else body.text = file ? await file.text() : $("import-text").value;
  $("import-message").textContent = "Reading measurements…";
  try {
    const data = await (await api("history/import/preview", body)).json();
    if (generation !== previewGeneration) {
      if (data.id) await api("history/import/cancel", { id: data.id });
      return;
    }
    if (data.sheets.length > 1) {
      const select = $("import-sheet");
      select.replaceChildren(
        new Option("Select a worksheet", ""),
        ...data.sheets.map((name) => new Option(name, name)),
      );
      select.value = body.sheet;
      select.parentElement.hidden = false;
    }
    previewId = data.id;
    $("import-confirm").disabled = !previewId;
    const count = (status) =>
      data.rows.filter((row) => row.status === status).length;
    $("import-message").textContent =
      data.sheets.length > 1 && !body.sheet
        ? "Select a worksheet and preview it."
        : `${data.detected} detected · ${data.valid} valid · ${count("new")} new · ${count("invalid")} invalid · ${count("duplicate")} duplicates · ${count("conflict")} conflicts` +
          (data.unknownColumns.length
            ? "\nUnrecognized columns: " + data.unknownColumns.join(", ")
            : "");
    $("import-rows").replaceChildren(
      ...data.rows.map((row) => {
        const tr = document.createElement("tr");
        for (const value of [
          row.status,
          row.provider,
          row.tariff,
          historyDate(row.startedAt),
          fmt(row.ookla?.downloadMbps),
          fmt(row.ookla?.uploadMbps),
          row.warning,
        ])
          tr.insertCell().textContent = value ?? "—";
        return tr;
      }),
    );
  } catch (error) {
    if (generation === previewGeneration)
      $("import-message").textContent = error.message;
  }
});
action("import-confirm", async () => {
  $("import-confirm").disabled = true;
  try {
    const data = await (
      await api("history/import/confirm", { id: previewId })
    ).json();
    previewId = undefined;
    $("history-import").close();
    await loadHistory();
    toast(
      `${data.outcomes.filter((r) => r.status === "new").length} imported. ${data.outcomes.filter((r) => r.status !== "new").length} skipped after recheck.`,
    );
  } catch (error) {
    $("import-message").textContent = error.message;
    $("import-confirm").disabled = !previewId;
  }
});

function openEventStream() {
  stream?.close();
  stream = new EventSource(
    "/api/events?" + new URLSearchParams({ monitorRange: selectedRange() }),
  );
  stream.onmessage = (event) => {
    const progress = JSON.parse(event.data);
    if (Object.hasOwn(progress, "batch")) {
      const wasActive = batch?.active;
      showBatch(progress.batch);
      if (wasActive && !batch?.active) {
        void inspect();
        void loadHistory().catch((error) => notice(error.message));
      }
    }
    if (Object.hasOwn(progress, "parallel")) receiveParallel(progress.parallel);
    if (Object.hasOwn(progress, "monitor")) receiveMonitor(progress.monitor);
    if (!progress.result || monitorActive || monitorHistoryId) return;
    if (progress.result.validity.status === "running") historicalId = null;
    if (!historicalId) render(progress);
    if (progress.result.metadata.endedAt && !progress.live)
      void loadHistory().catch((error) => notice(error.message));
  };
  stream.onerror = () =>
    notice(
      "Live connection interrupted. Reconnecting automatically; the backend measurement continues.",
    );
  stream.onopen = () => notice();
}

async function init() {
  try {
    const data = await (await api("state")).json();
    config = data.config;
    token = data.token;
    wireMonitor();
    wireParallel();
    setProvider(provider);
    serverConfig();
    showPhases();
    showKpis();
    if (data.result) render({ result: data.result });
    running = data.running;
    showBatch(data.batch);
    receiveMonitor(data.monitor);
    if (data.parallel?.active) $("measurement-mode").value = "parallel-monitor";
    receiveParallel(data.parallel);
    void loadHistory().catch((error) => notice(error.message));
    if (!running && !batch?.active && !monitorActive && !parallelStatus.active) await inspect();
    openEventStream();
    setInterval(updateMonitorClock, 1000);
    setInterval(updateClock, 1000);
  } catch (e) {
    notice(e.message);
  }
}
init();
