import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
const source = (
  await readFile(new URL("../../public/app.js", import.meta.url), "utf8")
).replace(/init\(\);\s*$/, "");
const monitorSource = await readFile(
  new URL("../../public/monitor.js", import.meta.url),
  "utf8",
);
const parallelSource = await readFile(
  new URL("../../public/parallel.js", import.meta.url),
  "utf8",
);
function frontend(clipboard?: { writeText: (text: string) => Promise<void> }) {
  const nodes = new Map<string, any>();
  const document = {
    getElementById: (id: string) => {
      if (!nodes.has(id))
        nodes.set(id, {
          textContent: "",
          value: "",
          hidden: true,
          disabled: false,
          innerHTML: "",
          addEventListener() {},
          showModal() {
            this.open = true;
          },
          focus() {
            this.focused = true;
          },
          select() {
            this.selected = true;
          },
        });
      return nodes.get(id);
    },
    querySelectorAll: () => [],
  };
  const context = createContext({
    document,
    navigator: { clipboard },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    console,
  });
  runInContext(monitorSource, context);
  runInContext(parallelSource, context);
  runInContext(source, context);
  return { context, nodes };
}
test("parallel mode hides default setup and disables group start while validating routes", () => {
  const { context, nodes } = frontend();
  runInContext(
    `$("measurement-mode").value = "parallel-monitor";
      parallelDiscovered = true;
      parallelStatus = { active: true, preparing: true };
      controls();`,
    context,
  );
  assert.equal(nodes.get("parallel-panel").hidden, false);
  assert.equal(nodes.get("default-network-setup").hidden, true);
  assert.equal(nodes.get("measurement-start-row").hidden, true);
  assert.equal(nodes.get("parallel-start").disabled, true);
  assert.equal(nodes.get("parallel-stop").hidden, false);
  runInContext("parallelStatus.preparing = false; controls();", context);
  assert.equal(nodes.get("parallel-start").disabled, false);
});

test("web copy is explicit and confirms success", async () => {
  const copies: string[] = [];
  const { context, nodes } = frontend({
    writeText: async (text) => {
      copies.push(text);
    },
  });
  assert.equal(copies.length, 0);
  await runInContext("copy('header\\tvalue','Excel headers')", context);
  assert.deepEqual(copies, ["header\tvalue"]);
  assert.equal(nodes.get("toast").textContent, "Excel headers copied");
  assert.equal(nodes.get("toast").hidden, false);
});
test("clipboard denial opens selected-text fallback without losing content", async () => {
  const { context, nodes } = frontend({
    writeText: async () => {
      throw new Error("Permission denied");
    },
  });
  await runInContext("copy('12,3\\tMagenta','Excel row')", context);
  assert.equal(nodes.get("clipboard-fallback").open, true);
  assert.equal(nodes.get("fallback-text").value, "12,3\tMagenta");
  assert.equal(nodes.get("fallback-text").selected, true);
  assert.match(nodes.get("fallback-reason").textContent, /Permission denied/);
});
test("missing browser clipboard API uses the same fallback", async () => {
  const { context, nodes } = frontend();
  await runInContext("copy('raw JSON','Raw JSON')", context);
  assert.equal(nodes.get("fallback-text").value, "raw JSON");
  assert.equal(nodes.get("clipboard-fallback").open, true);
});
test("frontend gates Excel and preserves inspectable invalid JSON", () => {
  const { context, nodes } = frontend();
  runInContext(
    "result={validity:{valid:false,status:'invalid'}};controls()",
    context,
  );
  assert.equal(nodes.get("copy-row").disabled, true);
  assert.equal(nodes.get("copy-json").disabled, false);
  runInContext(
    "result={validity:{valid:true,status:'successful'}};controls()",
    context,
  );
  assert.equal(nodes.get("copy-row").disabled, false);
});

test("completed result renders KPIs, ping gaps, tool sections and safe warning text", () => {
  const { context, nodes } = frontend();
  runInContext(
    `config={providers:{magenta:{label:'Magenta'}}};render({result:{metadata:{id:'test',provider:'magenta',tariffDownloadMbps:100,tariffUploadMbps:20,startedAt:'2026-12-02T12:00:00Z',endedAt:'2026-12-02T12:02:00Z',macOSVersion:'27.2.1'},validity:{valid:true,status:'successful'},phases:[{id:'idle',status:'completed',startedAt:'2026-12-02T12:00:00Z',endedAt:'2026-12-02T12:01:00Z'}],network:null,idlePing:[{id:'cloudflare',host:'1.1.1.1',stats:{medianMs:20,p95Ms:30,lossPercent:50},samples:[{sequence:0,timeSeconds:0,latencyMs:20},{sequence:1,timeSeconds:1,latencyMs:null}]}],loadedPing:[],comparisons:[],ookla:{downloadMbps:100,uploadMbps:20},networkQuality:null,warnings:['<script>unsafe</script>'],errors:[]}})`,
    context,
  );
  assert.match(nodes.get("kpis").innerHTML, /100/);
  assert.match(nodes.get("details").innerHTML, /Ookla Speedtest/);
  assert.match(
    nodes.get("details").innerHTML,
    /&lt;script&gt;unsafe&lt;\/script&gt;/,
  );
  assert.match(nodes.get("latency-chart").innerHTML, /lost sequence 1/);
  assert.equal(nodes.get("copy-row").disabled, false);
});

test("Test all uses batch guidance instead of the selected provider's SSID warning", () => {
  const { context, nodes } = frontend();
  runInContext(
    `config = { providers: {
      a1: { label: "A1", expectedSsids: ["A1-example"] },
      magenta: { label: "Magenta", expectedSsids: ["Magenta-example"] },
    }, speedtest: { serverId: 73500 } };
    setProvider("a1");
    showNetwork({ ssid: "Magenta-example" });`,
    context,
  );
  assert.match(nodes.get("ssid-warning").textContent, /for A1/);

  runInContext(
    `showBatch({ active: true, stage: "waiting", step: 2, total: 3,
      message: "Switch to Magenta-example." });
    showNetwork({ ssid: "A1-example" });
    showNetwork({ ssid: "Magenta-example" });`,
    context,
  );
  assert.equal(nodes.get("ssid-warning").hidden, true);
  assert.equal(nodes.get("ssid-warning").textContent, "");
  assert.match(
    nodes.get("batch-status").textContent,
    /Switch to Magenta-example/,
  );

  runInContext(
    `showBatch({ active: false, stage: "completed", message: "Done." });`,
    context,
  );
  assert.equal(nodes.get("ssid-warning").hidden, true);
  runInContext(`showNetwork({ ssid: "Magenta-example" });`, context);
  assert.match(nodes.get("ssid-warning").textContent, /for A1/);
});

test("monitor mode shows monitoring controls and hides Quality Test actions", () => {
  const { context, nodes } = frontend();
  runInContext(
    `
    config={speedtest:{serverId:73500},providers:{}};
    toolsReady=true;
    $("measurement-mode").value="latency-monitor";
    controls();
  `,
    context,
  );
  assert.equal(nodes.get("start").hidden, true);
  assert.equal(nodes.get("test-all").hidden, true);
  assert.equal(nodes.get("monitor-config").hidden, false);
  assert.equal(nodes.get("monitor-start").disabled, false);
  runInContext("monitorActive=true;controls()", context);
  assert.equal(nodes.get("monitor-start").hidden, true);
  assert.equal(nodes.get("measurement-mode").disabled, true);
});
