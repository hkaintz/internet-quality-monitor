const monitorActivities = [
  "Normal usage",
  "Home office",
  "Teams meeting",
  "Video conference",
  "Gaming",
  "Streaming",
  "Idle",
  "Other",
];
const monitorCategories = [
  "General connection issue",
  "Website loading stalled",
  "Audio interruption",
  "Video interruption",
  "Teams connection issue",
  "Gaming lag",
  "Streaming interruption",
  "Complete connection loss",
  "Other",
];
const monitorColors = {
  router: "#32857c",
  cloudflare: "#5277df",
  google: "#c0803b",
};
let monitorState = null;
let monitorActive = false;
let monitorBusy = false;
let monitorHistoryId = null;
let selectedIssue = null;
let monitorArrival = 0;
let monitorRangeGeneration = 0;
const selectedRange = () => Number($("monitor-range").value);
const isMonitorMode = () => $("measurement-mode").value === "latency-monitor";

function syncMonitorControls() {
  const mode = isMonitorMode();
  $("monitor-config").hidden = !mode || monitorActive;
  $("monitor-start").hidden =
    !mode || monitorActive || running || batch?.active;
  $("monitor-start").disabled = monitorBusy || !config;
  $("measurement-mode").disabled =
    Boolean(running || batch?.active || monitorActive || monitorBusy || parallelStatus.active);
  $("quality-progress").hidden = mode || parallelMode();
  $("results").hidden = mode || parallelMode();
  $("monitor-panel").hidden = !mode || !monitorState;
}

function showMonitor(value) {
  monitorState = value;
  monitorArrival = performance.now();
  if (!value) {
    for (const id of [
      "monitor-status",
      "monitor-summary",
      "monitor-context",
      "monitor-chart-note",
      "monitor-stats",
      "monitor-chart",
      "monitor-issues",
      "monitor-activities",
      "monitor-events",
    ])
      $(id).replaceChildren();
    $("monitor-controls").hidden = true;
    return;
  }
  $("monitor-controls").hidden = !value.active;
  $("monitor-status").textContent = value.validity.status;
  $("monitor-current-activity").value = value.activity;
  const network = value.network;
  $("monitor-context").textContent = [
    value.activity,
    network?.ssid,
    network?.rssiDbm == null ? null : `${network.rssiDbm} dBm`,
    value.attribution === "original"
      ? null
      : `Provider attribution ${value.attribution}`,
    value.termination ? `End reason ${value.termination}` : null,
    value.monitor.note || null,
  ]
    .filter(Boolean)
    .join(" · ");
  updateMonitorClock();
  const keys = [
    "latestMs",
    "minMs",
    "averageMs",
    "medianMs",
    "p95Ms",
    "p99Ms",
    "maxMs",
    "stddevMs",
    "sent",
    "received",
    "lossPercent",
  ];
  $("monitor-stats").innerHTML = ["router", "cloudflare", "google"]
    .map(
      (id) =>
        `<tr><th scope="row">${id}</th>${keys.map((key) => `<td>${fmt(value.statistics[id]?.[key])}</td>`).join("")}</tr>`,
    )
    .join("");
  const excluded = Object.values(value.statistics).reduce(
    (sum, stats) => sum + stats.excludedSamples,
    0,
  );
  $("monitor-chart-note").textContent =
    `Long ranges retain the peak and a loss marker per time bucket. ${excluded} probes excluded from loss and latency statistics.`;
  monitorChart(value);
  $("monitor-issues").replaceChildren(
    ...value.issues
      .slice()
      .reverse()
      .map((issue) => {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.className = "secondary";
        button.textContent = `${historyDate(issue.at)} · ${issue.category}`;
        button.onclick = () =>
          openMonitorIssue(issue.id).catch((error) => notice(error.message));
        item.append(button, issue.note ? ` ${issue.note}` : "");
        return item;
      }),
  );
  function list(id, items) {
    $(id).replaceChildren(
      ...items.map((text) => {
        const row = document.createElement("li");
        row.textContent = text;
        return row;
      }),
    );
  }
  list(
    "monitor-activities",
    value.activityChanges.map(
      (event) => `${historyDate(event.at)} · ${event.activity}`,
    ),
  );
  list("monitor-events", [
    ...value.events.map(
      (event) => `${historyDate(event.at)} · ${event.kind} · ${event.details}`,
    ),
    ...value.warnings,
    ...value.errors,
  ]);
}

function updateMonitorClock() {
  if (!monitorState) return;
  const r = monitorState;
  const elapsed =
    r.elapsed +
    (r.active ? Math.max(0, performance.now() - monitorArrival) / 1000 : 0);
  const duration =
    r.monitor.durationMinutes == null ? null : r.monitor.durationMinutes * 60;
  const remaining =
    r.active && duration !== null
      ? ` · ${time(Math.max(0, duration - elapsed))} remaining`
      : "";
  const p = r.metadata;
  $("monitor-summary").textContent =
    `${config.providers[p.provider]?.label ?? p.provider} · ${p.tariffDownloadMbps ?? "—"}/${p.tariffUploadMbps ?? "—"} Mbps · ${historyDate(p.startedAt)} · ${time(elapsed)} elapsed${remaining} · ${r.issueCount} issues` +
    (r.coverage?.coveragePercent != null
      ? ` · ${fmt(r.coverage.coveragePercent)}% coverage · ${r.coverage.processRestarts} restarts`
      : "");
}

function monitorChart(view) {
  const x = (t) =>
    55 + ((t - view.start) / Math.max(1, view.elapsed - view.start)) * 925;
  const maxY = Math.max(
    10,
    ...view.chart.flatMap((s) => s.points.map((p) => p[1] ?? 0)),
  );
  const y = (ms) => 182 - (ms / maxY) * 150;
  let plot = "";
  for (const period of view.networkPeriods ?? []) {
    if (period.attribution === "original") continue;
    const start = x(Math.max(view.start, period.startedAtSeconds));
    const end = x(
      Math.min(view.elapsed, period.endedAtSeconds ?? view.elapsed),
    );
    if (end > start)
      plot += `<rect x="${start}" y="22" width="${end - start}" height="160" class="monitor-network-period"><title>Provider attribution ${escapeHtml(period.attribution)}</title></rect>`;
  }
  for (let i = 0; i < 5; i++) {
    const v = (maxY * i) / 4,
      t = view.start + ((view.elapsed - view.start) * i) / 4;
    plot += `<line x1="55" x2="980" y1="${y(v)}" y2="${y(v)}"/><text x="5" y="${y(v) + 4}">${fmt(v, 0)} ms</text><text x="${x(t)}" y="215" text-anchor="middle">${time(t)}</text>`;
  }
  for (const series of view.chart) {
    let path = "",
      previous = null;
    const c = monitorColors[series.id];
    for (const [t, ms] of series.points) {
      if (ms === null) {
        previous = null;
        const yy =
          187 + ["router", "cloudflare", "google"].indexOf(series.id) * 5;
        plot += `<path d="M${x(t) - 2} ${yy - 2} l4 4 m0 -4 l-4 4" stroke="${c}"><title>${escapeHtml(series.id)} packet loss at ${time(t)}</title></path>`;
        continue;
      }
      const move =
        previous === null ||
        series.breaks?.some(
          (boundary) => boundary > previous && boundary <= t,
        ) ||
        t - previous >
          Math.max(
            view.monitor.intervalSeconds * 2,
            (view.elapsed - view.start) / 70,
          );
      path += `${move ? "M" : "L"}${x(t)},${y(ms)} `;
      if (move)
        plot += `<circle cx="${x(t)}" cy="${y(ms)}" r="2" fill="${c}"/>`;
      previous = t;
    }
    plot += `<path d="${path}" fill="none" stroke="${c}" stroke-width="1.7"/>`;
  }
  for (const issue of view.markers) {
    const xx = x(issue.seconds);
    plot += `<line x1="${xx}" x2="${xx}" y1="24" y2="182" class="monitor-event-line"/>
      <path d="M${xx} 6 l7 7 -7 7 -7 -7 z" class="monitor-event" tabindex="0" role="button"
       aria-label="${escapeHtml(issue.category)} at ${time(issue.seconds)}" data-issue="${escapeHtml(issue.id)}">
      <title>${escapeHtml(issue.category)} · ${time(issue.seconds)}</title></path>`;
  }
  $("monitor-chart").innerHTML = plot;
}

async function openMonitorIssue(id) {
  const measurementId = monitorState.id;
  const endpoint = monitorHistoryId ? "history/monitor" : "monitor";
  const data = await (
    await api(
      endpoint + "?" + new URLSearchParams({ id: measurementId, issue: id }),
    )
  ).json();
  const issue = data.issue;
  selectedIssue = {
    id,
    measurementId,
    historical: Boolean(monitorHistoryId) || !monitorActive,
  };
  $("monitor-issue-meta").textContent =
    `${historyDate(issue.at)} · ${issue.activity}`;
  $("monitor-issue-category").value = issue.category;
  $("monitor-issue-note").value = issue.note;
  $("monitor-issue-samples").innerHTML = data.samples
    .map(
      (sample) =>
        `<tr><td>${fmt(sample.timeSeconds - issue.seconds)}</td><td>${escapeHtml(sample.target)}</td>
    <td>${fmt(sample.sequence)}</td><td>${fmt(sample.reportedRttMs ?? sample.latencyMs)}</td>
    <td>${escapeHtml(sample.monitorExclusion ?? (sample.latencyMs === null ? "Lost" : "Received"))}</td></tr>`,
    )
    .join("");
  if (!$("monitor-issue-dialog").open) $("monitor-issue-dialog").showModal();
}

async function openMonitorHistory(id) {
  const generation = ++monitorRangeGeneration;
  const view = await (
    await api(
      "history/monitor?" + new URLSearchParams({ id, range: selectedRange() }),
    )
  ).json();
  if (
    generation !== monitorRangeGeneration ||
    monitorActive ||
    running ||
    batch?.active
  )
    return;
  monitorHistoryId = id;
  $("measurement-mode").value = "latency-monitor";
  showMonitor(view);
  controls();
}

function receiveMonitor(view) {
  const wasActive = monitorActive;
  monitorActive = Boolean(view?.active);
  if (monitorActive) {
    historicalId = null;
    monitorHistoryId = null;
    $("measurement-mode").value = "latency-monitor";
  }
  if (
    view &&
    !monitorHistoryId &&
    (view.range === selectedRange() || !monitorState)
  )
    showMonitor(view);
  if (wasActive && !monitorActive) {
    void loadHistory().catch((error) => notice(error.message));
    void inspect();
  }
  controls();
}

function wireMonitor() {
  const fill = (id, items) =>
    $(id).replaceChildren(...items.map((value) => new Option(value, value)));
  fill("monitor-initial-activity", monitorActivities);
  fill("monitor-current-activity", monitorActivities);
  fill("monitor-issue-category", monitorCategories);
  $("measurement-mode").addEventListener("change", controls);
  $("monitor-range").addEventListener("change", () => {
    if (monitorHistoryId || (monitorState && !monitorActive)) {
      void openMonitorHistory(monitorHistoryId ?? monitorState.id).catch(
        (error) => notice(error.message),
      );
    } else openEventStream();
  });
  $("monitor-current-activity").addEventListener("change", () =>
    api("monitor/activity", {
      activity: $("monitor-current-activity").value,
    }).catch((error) => notice(error.message)),
  );
  const activateMarker = (event) => {
    const id = event.target.dataset?.issue;
    if (id) void openMonitorIssue(id).catch((error) => notice(error.message));
  };
  $("monitor-chart").addEventListener("click", activateMarker);
  $("monitor-chart").addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") activateMarker(event);
  });
  action("monitor-start", async () => {
    if (
      monitorBusy ||
      !$("download").reportValidity() ||
      !$("upload").reportValidity()
    )
      return;
    const mismatch = ssidWarning();
    if (mismatch && !confirm($("ssid-warning").textContent)) return;
    monitorBusy = true;
    controls();
    try {
      const response = await (
        await api("monitor/start", {
          provider,
          downloadMbps: $("download").value
            ? Number($("download").value)
            : null,
          uploadMbps: $("upload").value ? Number($("upload").value) : null,
          confirmSsidMismatch: mismatch,
          monitor: {
            durationMinutes: $("monitor-duration").value
              ? Number($("monitor-duration").value)
              : null,
            intervalSeconds: Number($("monitor-interval").value),
            initialActivity: $("monitor-initial-activity").value,
            note: $("monitor-note").value,
          },
        })
      ).json();
      receiveMonitor(response.monitor);
    } finally {
      monitorBusy = false;
      controls();
    }
  });
  action("monitor-stop", async () => {
    await api("monitor/stop", {});
  });
  action("monitor-cancel", async () => {
    await api("cancel", {});
  });
  action("monitor-mark", async () => {
    await api("monitor/issue", {});
    toast("Connection issue marked");
  });
  action("monitor-issue-save", async () => {
    if (!selectedIssue) return;
    const historical = selectedIssue.historical || !monitorActive;
    await api(historical ? "history/monitor/edit" : "monitor/issue/edit", {
      id: selectedIssue.id,
      measurementId: selectedIssue.measurementId,
      category: $("monitor-issue-category").value,
      note: $("monitor-issue-note").value,
    });
    $("monitor-issue-dialog").close();
    if (historical) await openMonitorHistory(selectedIssue.measurementId);
  });
  action("monitor-issue-close", () => $("monitor-issue-dialog").close());
  syncMonitorControls();
}
