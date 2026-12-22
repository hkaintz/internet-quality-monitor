let parallelStatus = {};
let parallelData = null;
let parallelSaved = null;
let parallelInterfaces = [];
let parallelDiscovered = false;
let parallelDiscovering = false;
let parallelRequest = 0;
let parallelBusy = false;
let parallelIssue = null;
const parallelHidden = new Set();
const parallelTargets = new Set(["cloudflare", "google", "router"]);
const parallelMode = () => $("measurement-mode").value === "parallel-monitor";
const parallelColors = ["#16886b", "#3865c8", "#be6120", "#9846a5", "#8a3964", "#35777f"];
const targetNames = {router: "Gateway", cloudflare: "Cloudflare", google: "Google"};
const availabilityColors = {
  available: "#188368", uncertain: "#828995", "external-only": "#cb521e",
  "including-gateway": "#aa244a", "gateway-unknown": "#95632c",
};
const availabilityNames = {
  available: "External reply observed", uncertain: "Insufficient evidence",
  "external-only": "Both external probes lost, gateway responding",
  "including-gateway": "Both external probes and gateway lost",
  "gateway-unknown": "Both external probes lost, gateway unknown",
};
const parallelDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Vienna", timeZoneName: "shortOffset", month: "short", day: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const parallelClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const parallelSeconds = (seconds) => seconds == null ? "—" : `${fmt(seconds, 1)} s`;
const parallelPercent = (value) => value == null ? "—" : `${fmt(value)}%`;
const parallelLabel = (session) =>
  `${config.providers[session.provider]?.label ?? session.provider} · ${session.path?.interface ?? "—"}`;
const parallelAction = (work) => async (event) => {
  try {
    await work(event);
  } catch (error) {
    $("parallel-message").textContent = error.message;
  }
};

function syncParallelControls() {
  const mode = parallelMode();
  $("parallel-panel").hidden = !mode;
  $("measurement-start-row").hidden = mode;
  $("default-network-setup").hidden = mode;
  $("refresh").hidden = mode;
  $("parallel-forms").hidden = Boolean(parallelSaved);
  $("parallel-current").hidden = !parallelSaved;
  $("parallel-add").hidden = Boolean(parallelSaved);
  $("parallel-start").hidden = Boolean(parallelSaved);
  $("parallel-stop").hidden = Boolean(parallelSaved) || !parallelStatus.active;
  $("parallel-start").disabled = !!(parallelBusy || parallelStatus.preparing ||
    running || batch?.active || monitorActive);
  $("parallel-stop").disabled = parallelBusy;
  document.querySelectorAll("#parallel-forms [data-start]").forEach(button => {
    button.disabled = $("parallel-start").disabled;
  });
  if (mode && !parallelDiscovered && !parallelDiscovering) {
    void parallelAction(discoverParallel)();
  }
}

function pathDescription(path) {
  return [
    path.interface, path.hardwarePort, path.link,
    path.verified ? "IPv4 route verified" : "IPv4 route unverified",
    path.attribution === "paused" ? "Probes paused" :
      path.attribution === "uncertain" ? "Wi-Fi identity unverified" : null,
    path.localIPv4, path.gateway ? `gateway ${path.gateway}` : null,
    path.wanIPv4 ? `public ${path.wanIPv4}` : null,
    path.verified ? `HTTPS ${path.internet}` : null, path.ssid,
    path.rssiDbm == null ? null : `${path.rssiDbm} dBm`,
  ].filter(Boolean).join(" · ");
}

async function discoverParallel() {
  parallelDiscovering = true;
  $("parallel-message").textContent = "Checking network interfaces…";
  try {
    const data = await (await api("interfaces")).json();
    parallelInterfaces = data.interfaces;
    parallelDiscovered = true;
    const complete = document.createDocumentFragment();
    for (const path of parallelInterfaces) {
      const row = document.createElement("li");
      row.textContent = pathDescription(path);
      complete.append(row);
    }
    $("parallel-interface-list").replaceChildren(complete);
    $("parallel-forms").querySelectorAll("[data-interface]").forEach(fillInterfaces);
    if (!$("parallel-forms").children.length) addParallelForm();
    $("parallel-message").textContent = "";
  } finally {
    parallelDiscovering = false;
  }
}

function fillInterfaces(select) {
  const current = select.value;
  select.replaceChildren(new Option("Select an interface", ""), ...parallelInterfaces.map(path => {
    const description = [path.interface, path.hardwarePort,
      path.verified ? path.gateway : "unavailable"].filter(Boolean).join(" · ");
    const option = new Option(description, path.interface);
    option.disabled = !path.verified;
    return option;
  }));
  select.value = parallelInterfaces.some(path => path.interface === current && path.verified) ? current : "";
}

function addParallelForm() {
  if ($("parallel-forms").children.length >= 4) return;
  const form = document.createElement("form");
  form.className = "parallel-card";
  form.innerHTML = `
    <label>Provider <select data-provider-select required></select></label>
    <div class="history-actions">
      <label>Down (Mbps) <input data-down type="number" step="any" min="0.001" max="100000" /></label>
      <label>Up (Mbps) <input data-up type="number" step="any" min="0.001" max="100000" /></label>
    </div>
    <label>Interface <select data-interface required></select></label>
    <div class="history-actions">
      <label>Duration <select data-duration>${$("monitor-duration").innerHTML}</select></label>
      <label>Ping interval <select data-interval>${$("monitor-interval").innerHTML}</select></label>
    </div>
    <label>Activity <select data-activity></select></label>
    <label>Note <input data-note maxlength="2000" /></label>
    <label><input type="checkbox" data-confirm /> Confirm provider assignment if the Wi-Fi SSID differs</label>
    <div class="history-actions">
      <button type="submit" class="primary" data-start>Start session</button>
      <button type="button" class="secondary" data-remove>Remove</button>
    </div>`;
  const providerSelect = form.querySelector("[data-provider-select]");
  providerSelect.replaceChildren(...Object.entries(config.providers)
    .map(([id, value]) => new Option(value.label, id)));
  providerSelect.value = provider;
  const tariff = () => {
    const plan = config.providers[providerSelect.value];
    form.querySelector("[data-down]").value = plan.downloadMbps ?? "";
    form.querySelector("[data-up]").value = plan.uploadMbps ?? "";
  };
  tariff();
  providerSelect.addEventListener("change", tariff);
  fillInterfaces(form.querySelector("[data-interface]"));
  form.querySelector("[data-activity]").replaceChildren(...monitorActivities.map(value => new Option(value)));
  form.querySelector("[data-remove]").onclick = () => form.remove();
  form.onsubmit = parallelAction(async event => {
    event.preventDefault();
    await startParallel([form]);
  });
  $("parallel-forms").append(form);
  syncParallelControls();
}

async function startParallel(forms) {
  if (!forms.length || forms.some(form => !form.reportValidity())) return;
  const sessions = forms.map(form => {
    const input = attr => form.querySelector(`[data-${attr}]`);
    const value = attr => input(attr).value;
    return {
      provider: value("provider-select"), interface: value("interface"),
      downloadMbps: value("down") ? Number(value("down")) : null,
      uploadMbps: value("up") ? Number(value("up")) : null,
      confirmSsidMismatch: input("confirm").checked,
      monitor: {
        durationMinutes: value("duration") ? Number(value("duration")) : null,
        intervalSeconds: Number(value("interval")), initialActivity: value("activity"), note: value("note"),
      },
    };
  });
  parallelBusy = true;
  $("parallel-message").textContent = "Verifying the selected routes…";
  syncParallelControls();
  try {
    receiveParallel(await (await api("parallel/start", {sessions})).json());
    for (const form of forms) form.remove();
    $("parallel-message").textContent = "";
  } finally {
    parallelBusy = false;
    syncParallelControls();
  }
}

async function stopParallel(body) {
  parallelBusy = true;
  $("parallel-message").textContent = "Stopping and saving…";
  syncParallelControls();
  try {
    receiveParallel(await (await api("parallel/stop", body)).json());
    $("parallel-message").textContent = "";
  } finally {
    parallelBusy = false;
    syncParallelControls();
  }
}

function receiveParallel(status) {
  const previous = parallelStatus;
  parallelStatus = status ?? {};
  if (!parallelSaved && (status?.groupId !== previous.groupId || status?.preparing !== previous.preparing ||
    JSON.stringify(status?.sessions) !== JSON.stringify(previous.sessions)))
    void parallelAction(updateParallel)();
  if (previous.active && !status?.active) void inspect();
  if (previous.sessions?.some(session => session.active &&
    !status?.sessions.some(current => current.id === session.id && current.active)))
    void loadHistory().catch(error => notice(error.message));
  controls();
}

async function updateParallel() {
  const group = parallelSaved ?? parallelStatus.groupId;
  if (!group || !parallelMode()) return;
  const generation = ++parallelRequest;
  const query = new URLSearchParams({group, range: $("parallel-range").value});
  if (parallelSaved) query.set("saved", "true");
  if ($("parallel-overlap").checked) query.set("overlap", "true");
  const data = await (await api("parallel?" + query)).json();
  if (generation !== parallelRequest) return;
  parallelData = data;
  renderParallel();
}

async function openParallelHistory(group) {
  parallelSaved = group;
  $("measurement-mode").value = "parallel-monitor";
  controls();
  await updateParallel();
  $("parallel-title").scrollIntoView();
}

function editParallelIssue(id, issue) {
  parallelIssue = {id, issue: issue.id};
  $("parallel-issue-category").value = issue.category;
  $("parallel-issue-note").value = issue.note;
  $("parallel-issue-dialog").showModal();
}

function createParallelCard(id) {
  const card = document.createElement("article");
  card.className = "parallel-card";
  card.dataset.session = id;
  card.innerHTML = `
    <h3></h3><p data-path></p><p data-live></p><p data-outage></p><p data-error></p>
    <div class="history-actions" data-controls>
      <label>Activity <select data-live-activity></select></label>
      <button class="primary" data-mark>Mark issue</button>
      <button class="secondary" data-stop>Stop &amp; Save</button>
    </div>
    <details><summary>Outages, network events and marked issues</summary><ul></ul></details>`;
  const activity = card.querySelector("[data-live-activity]");
  activity.replaceChildren(...monitorActivities.map(value => new Option(value)));
  activity.onchange = parallelAction(() => api("parallel/activity", {id, activity: activity.value}));
  card.querySelector("[data-stop]").onclick = parallelAction(() => stopParallel({id}));
  card.querySelector("[data-mark]").onclick = parallelAction(async () => {
    const issue = await (await api("parallel/issue", {id})).json();
    editParallelIssue(id, issue);
    await updateParallel();
  });
  return card;
}

function renderParallel() {
  const data = parallelData;
  if (!data) return;
  $("parallel-comparison").hidden = !data.sessions.length;
  $("parallel-export").href = "/api/history/download/json?" + new URLSearchParams({group: data.groupId});
  const container = $("parallel-sessions");
  const cards = new Map([...container.children].map(card => [card.dataset.session, card]));
  for (const session of data.sessions) {
    const card = cards.get(session.id) ?? createParallelCard(session.id);
    if (!cards.delete(session.id)) container.append(card);
    const set = (selector, value) => (card.querySelector(selector).textContent = value);
    set("h3", `${parallelLabel(session)} · ${session.tariff.map(v => v ?? "—").join("/")} Mbps`);
    set("[data-path]", session.path ? pathDescription(session.path) : "");
    const internet = ["cloudflare", "google"].map(id => {
      const stats = session.sessionStatistics[id];
      return `${targetNames[id]} ${fmt(stats?.latestMs)} ms · ${parallelPercent(stats?.lossPercent)} loss`;
    });
    set("[data-live]", [session.status, time(session.elapsed), ...internet].join(" · "));
    set("[data-outage]", `${session.sessionAvailability.outageCount} outages · ${parallelSeconds(session.sessionAvailability.outageSeconds)} total${session.sessionAvailability.ongoing ? " · Outage in progress" : ""}`);
    set("[data-error]", session.errors.join(" · "));
    card.querySelector("[data-controls]").hidden = !session.active || Boolean(parallelSaved);
    const activity = card.querySelector("[data-live-activity]");
    if (document.activeElement !== activity) activity.value = session.activity;
    const list = card.querySelector("ul");
    if (card.querySelector("details").open || !list.childElementCount) {
      const items = [
        ...session.events.slice(-20).map(event => [Date.parse(event.at), event.details]),
        ...session.issues.slice(-20).map(issue => [Date.parse(issue.at), `${issue.category}${issue.note ? " · " + issue.note : ""}`, issue]),
        ...session.outages.slice(-20).map(outage => [outage.start, [outage.ongoing ? "Ongoing outage" : `Until ${parallelDate.format(outage.end)}`, parallelSeconds(outage.durationSeconds), ...outage.classifications.map(key => availabilityNames[key])].join(" · ")]),
      ].sort((a, b) => b[0] - a[0]);
      list.replaceChildren(...items.map(([at, value, issue]) => {
        const item = document.createElement("li");
        item.textContent = `${parallelDate.format(at)} · ${value}`;
        if (issue && session.active && !parallelSaved) {
          const edit = document.createElement("button");
          edit.className = "text-button";
          edit.textContent = "Edit";
          edit.onclick = () => editParallelIssue(session.id, issue);
          item.append(" ", edit);
        }
        return item;
      }));
    }
  }
  for (const card of cards.values()) card.remove();
  drawParallel();
}

function drawParallel() {
  const data = parallelData;
  const all = data.sessions;
  const visible = all.filter(s => !parallelHidden.has(s.id));
  const controls = $("parallel-filters");
  const options = [
    ...all.map(s => [s.id, parallelLabel(s), !parallelHidden.has(s.id), parallelHidden, true]),
    ...Object.entries(targetNames).map(([id, name]) => [id, name, parallelTargets.has(id), parallelTargets, false]),
  ];
  if (controls.dataset.keys !== options.map(option => option[0]).join(",")) {
    controls.dataset.keys = options.map(option => option[0]).join(",");
    controls.replaceChildren(...options.map(([id, label, checked, state, reverse]) => {
      const element = document.createElement("label");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = checked;
      check.onchange = () => {
        if (check.checked !== reverse) state.add(id);
        else state.delete(id);
        drawParallel();
      };
      element.append(check, " ", label);
      return element;
    }));
  }
  const {start, end} = data;
  const chart = $("parallel-chart");
  const timeline = $("parallel-timeline");
  const stats = $("parallel-stats");
  stats.innerHTML = visible.flatMap(s => ["cloudflare", "google"].map((id, idx) => {
    const metric = s.statistics[id] ?? {};
    const cells = [targetNames[id], fmt(metric.medianMs), fmt(metric.p95Ms), fmt(metric.p99Ms),
      fmt(metric.lossPercent), fmt(metric.spikes50)];
    const combined = [s.availability.outageCount, parallelSeconds(s.availability.outageSeconds),
      parallelSeconds(s.availability.longestSeconds), parallelPercent(s.availability.percent),
      parallelSeconds(s.availability.unknownSeconds),
      `${s.concurrentOutages} / ${parallelSeconds(s.concurrentSeconds)}`,
      `${s.exclusiveOutages} / ${parallelSeconds(s.exclusiveSeconds)}`];
    return `<tr>${idx ? "" : `<th rowspan="2" scope="rowgroup">${escapeHtml(parallelLabel(s))}</th>`}
      ${cells.map(c => `<td>${escapeHtml(c)}</td>`).join("")}
      ${idx ? "" : combined.map(c => `<td rowspan="2">${escapeHtml(c)}</td>`).join("")}</tr>`;
  })).join("");
  if (!(end > start) || !visible.length) {
    chart.replaceChildren();
    timeline.replaceChildren();
    $("parallel-chart-note").textContent = data.overlap && !(end > start)
      ? "The sessions have no overlapping time." : "No visible samples.";
    return;
  }
  const x = t => 125 + 840 * (t - start) / (end - start);
  const targetSeries = visible.flatMap(s => s.series
    .filter(series => parallelTargets.has(series.id))
    .map(series => ({...series, session: s})));
  const max = targetSeries.reduce((highest, series) =>
    series.points.reduce((peak, [, rtt]) => Math.max(peak, rtt ?? 0), highest), 50);
  const y = rtt => 212 - 180 * rtt / max;
  let plot = "";
  for (let i = 0; i <= 4; i++) {
    const ms = max * i / 4;
    const t = start + (end - start) * i / 4;
    plot += `<line x1="125" y1="${y(ms)}" x2="965" y2="${y(ms)}" class="parallel-gridline"/>
      <text x="115" y="${y(ms)}" text-anchor="end">${fmt(ms, 1)} ms</text>
      <text x="${x(t)}" y="250" text-anchor="middle">${parallelClock.format(t)}</text>`;
  }
  for (const series of targetSeries) {
    const {session: s, id, points, breaks} = series;
    const color = parallelColors[all.indexOf(s) % parallelColors.length];
    const dash = {router: "2 4", cloudflare: "", google: "7 4"}[id];
    let path = "";
    let prior = null;
    let breakIndex = 0;
    for (const [t, rtt] of points) {
      const cx = x(t);
      let restart = false;
      while (breaks[breakIndex] <= t) {
        restart = true;
        breakIndex++;
      }
      if (rtt == null) {
        plot += `<path d="M${cx - 3} 215l6 6m-6 0l6 -6" stroke="${color}">
          <title>${escapeHtml(parallelLabel(s))} · ${targetNames[id]} · lost probe · ${parallelDate.format(t)}</title></path>`;
        prior = null;
        continue;
      }
      const command = prior == null || restart || t - prior > Math.max(s.settings.intervalSeconds * 1600, (end - start) / 70) ? "M" : "L";
      path += `${command}${cx},${y(rtt)}`;
      if (command === "M" || rtt > 50)
        plot += `<circle cx="${cx}" cy="${y(rtt)}" r="${rtt > 50 ? 3 : 1.5}" fill="${color}">
          <title>${escapeHtml(parallelLabel(s))} · ${targetNames[id]} · ${fmt(rtt)} ms · ${parallelDate.format(t)}</title></circle>`;
      prior = t;
    }
    plot += `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.5" stroke-dasharray="${dash}"/>`;
  }
  for (const s of visible) {
    const color = parallelColors[all.indexOf(s) % parallelColors.length];
    for (const event of [...s.events, ...s.issues]) {
      const at = Date.parse(event.at);
      if (at < start || at > end) continue;
      const xx = x(at);
      const eventLabel = escapeHtml(event.details ?? event.category);
      const mark = event.category ? `M${xx} 6l4 4 -4 4 -4 -4z` : `M${xx} 17v8`;
      plot += `<path d="${mark}" stroke="${color}" fill="${color}" tabindex="0"><title>${escapeHtml(parallelLabel(s))} · ${eventLabel} · ${parallelDate.format(at)}</title></path>`;
    }
  }
  chart.innerHTML = plot;
  timeline.setAttribute("viewBox", `0 0 1000 ${visible.length * 22 + 15}`);
  timeline.innerHTML = visible.map((s, i) => {
    const y = i * 22 + 3;
    return `<text x="115" y="${y + 11}" text-anchor="end" fill="${parallelColors[all.indexOf(s) % parallelColors.length]}">${escapeHtml(parallelLabel(s))}</text>
      <rect x="125" y="${y}" width="840" height="14" fill="${availabilityColors.uncertain}"/>
      ${s.timeline.map(p => `<rect x="${x(p.start)}" y="${y}" width="${x(p.end) - x(p.start)}" height="14" fill="${availabilityColors[p.state]}"><title>${availabilityNames[p.state]} · ${parallelDate.format(p.start)} – ${parallelDate.format(p.end)}</title></rect>`).join("")}`;
  }).join("");
  $("parallel-chart-note").textContent = `${parallelDate.format(start)} – ${parallelDate.format(end)} (Vienna). Solid Cloudflare, dashed Google, dotted gateway. Crosses mark lost probes, diamonds mark reported issues. ${visible.some(s => s.displayAggregated) ? "Mixed timeline intervals may appear gray at this zoom." : ""}`;
}

function wireParallel() {
  $("parallel-discover").onclick = parallelAction(discoverParallel);
  $("parallel-add").onclick = addParallelForm;
  $("parallel-start").onclick = parallelAction(() => startParallel([...$("parallel-forms").children]));
  $("parallel-stop").onclick = parallelAction(() => stopParallel({all: true}));
  $("parallel-current").onclick = parallelAction(async () => {
    parallelSaved = null;
    parallelData = null;
    $("parallel-sessions").replaceChildren();
    $("parallel-comparison").hidden = true;
    controls();
    await updateParallel();
  });
  $("parallel-range").onchange = parallelAction(updateParallel);
  $("parallel-overlap").onchange = parallelAction(updateParallel);
  $("measurement-mode").addEventListener("change", parallelAction(updateParallel));
  $("parallel-issue-category").replaceChildren(...monitorCategories.map(value => new Option(value)));
  $("parallel-issue-close").onclick = () => $("parallel-issue-dialog").close();
  $("parallel-issue-form").onsubmit = parallelAction(async event => {
    event.preventDefault();
    await api("parallel/issue/edit", {
      ...parallelIssue, category: $("parallel-issue-category").value, note: $("parallel-issue-note").value,
    });
    $("parallel-issue-dialog").close();
    await updateParallel();
  });
  setInterval(() => {
    if (!parallelSaved && parallelStatus.active) void parallelAction(updateParallel)();
  }, 5000);
}
