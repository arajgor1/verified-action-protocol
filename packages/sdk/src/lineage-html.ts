import type { LineageSummary, ProvDocument } from "@verified-action-protocol/protocol";

export interface LineageHtmlInput {
  taskId: string;
  generatedAt: string;
  prov: ProvDocument;
  mermaid: string;
  summary: LineageSummary;
  signature?: string;
}

function escHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Encodes JSON safely for embedding inside a <script type="application/json"> tag. */
function safeJsonEmbed(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Renders a completely self-contained offline HTML task lineage report with an interactive
 * zoomable stage diagram, chronological timeline, budget and cost summary, denial counts,
 * clickable node detail inspector, Mermaid source and W3C PROV-JSON view.
 * Loads zero external resources and enforces default-src 'none' via CSP.
 */
export function renderLineageHtml(input: LineageHtmlInput): string {
  const { taskId, generatedAt, prov, mermaid, summary, signature } = input;
  const payload = safeJsonEmbed({ taskId, generatedAt, prov, mermaid, summary, signature: signature ?? null });

  const statusBadge = summary.verified_complete
    ? '<span class="badge ok">VERIFIED COMPLETE</span>'
    : summary.operations.unknown > 0
      ? '<span class="badge unk">HAS UNKNOWN OUTCOMES</span>'
      : '<span class="badge warn">NOT VERIFIED COMPLETE</span>';

  const suspendedBanner = summary.suspended_at
    ? `<div class="banner bad">Task suspended at <code>${escHtml(summary.suspended_at)}</code> after repeated denials.</div>`
    : "";

  const costHtml = summary.cost
    ? (() => {
        const total = Number((summary.cost.spent + summary.cost.reserved).toFixed(6));
        const pct = summary.cost.cap && summary.cost.cap > 0 ? Math.min(100, Math.round((total / summary.cost.cap) * 100)) : 0;
        const capStr = summary.cost.cap !== null ? `${summary.cost.cap} ${escHtml(summary.cost.unit)}` : "no cap";
        return `<div class="kpi-val">${escHtml(summary.cost.spent)} spent / ${escHtml(summary.cost.reserved)} reserved <span class="mut">${escHtml(summary.cost.unit)}</span></div>
<div class="kpi-sub">Cap: ${capStr}</div>
${summary.cost.cap !== null ? `<div class="bar"><div class="bar-fill" style="width:${pct}%"></div></div>` : ""}`;
      })()
    : '<div class="kpi-val">No cost declared</div><div class="kpi-sub">Counting limits only</div>';

  const opCapStr = summary.limits.max_operations !== null ? `${summary.limits.operations_used} / ${summary.limits.max_operations}` : `${summary.limits.operations_used} (no cap)`;

  const reasonEntries = Object.entries(summary.denials.by_reason).sort((a, b) => b[1] - a[1]);
  const reasonPills =
    reasonEntries.length > 0
      ? reasonEntries.map(([r, n]) => `<span class="pill bad">${escHtml(r)}: ${n}</span>`).join(" ")
      : '<span class="mut">No denials recorded</span>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<title>VAP Lineage — ${escHtml(taskId)}</title>
<style>
:root{--bg:#f8fafc;--card:#ffffff;--fg:#0f172a;--mut:#64748b;--line:#e2e8f0;--accent:#2563eb;--ok:#15803d;--ok-bg:#dcfce7;--warn:#a16207;--warn-bg:#fef9c3;--bad:#b91c1c;--bad-bg:#fee2e2;--unk:#6d28d9;--unk-bg:#ede9fe;--lane:#f1f5f9}
@media (prefers-color-scheme:dark){:root{--bg:#0b1120;--card:#111827;--fg:#f1f5f9;--mut:#94a3b8;--line:#1f2937;--accent:#60a5fa;--ok:#4ade80;--ok-bg:#14532d;--warn:#facc15;--warn-bg:#422006;--bad:#f87171;--bad-bg:#450a0a;--unk:#c4b5fd;--unk-bg:#2e1065;--lane:#172033}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
header{background:var(--card);border-bottom:1px solid var(--line);padding:16px 24px}
.top-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
h1{font-size:18px;margin:0;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.goal{margin:6px 0 0;color:var(--mut);max-width:960px}
.meta{margin-top:8px;font-size:12px;color:var(--mut);display:flex;flex-wrap:wrap;gap:14px}
.badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.03em;border:1px solid currentColor}
.badge.ok{color:var(--ok);background:var(--ok-bg)}.badge.warn{color:var(--warn);background:var(--warn-bg)}.badge.bad{color:var(--bad);background:var(--bad-bg)}.badge.unk{color:var(--unk);background:var(--unk-bg)}
.banner{margin:12px 24px 0;padding:10px 14px;border-radius:8px;border:1px solid currentColor;font-weight:600}
.banner.bad{color:var(--bad);background:var(--bad-bg)}
main{padding:16px 24px 40px;max-width:1520px;margin:0 auto}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.kpi-title{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--mut);margin-bottom:4px}
.kpi-val{font-size:16px;font-weight:700}.kpi-sub{font-size:12px;color:var(--mut);margin-top:2px}
.bar{height:6px;background:var(--line);border-radius:99px;overflow:hidden;margin-top:8px}.bar-fill{height:100%;background:var(--accent)}
.pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;margin:2px 4px 2px 0;border:1px solid var(--line)}
.pill.bad{color:var(--bad);border-color:var(--bad);background:var(--bad-bg)}
.workspace{display:grid;grid-template-columns:1fr 360px;gap:16px;align-items:start}
@media (max-width:1024px){.workspace{grid-template-columns:1fr}}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.btn-group{display:flex;flex-wrap:wrap;gap:6px}
button{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer}
button:hover{border-color:var(--accent)}button.active{background:var(--accent);color:#fff;border-color:var(--accent)}
.svg-wrap{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:auto;min-height:420px;max-height:680px;position:relative}
#diagram{display:block;transform-origin:0 0}
.node{cursor:pointer}.node rect{rx:8;ry:8;stroke-width:1.5;transition:stroke-width .1s}
.node:hover rect{stroke-width:2.5}.node.selected rect{stroke-width:3;stroke:var(--accent)}
.edge{fill:none;stroke:var(--mut);stroke-width:1.25;opacity:.6}.edge.highlight{stroke:var(--accent);stroke-width:2.2;opacity:1}.edge.denied{stroke:var(--bad);stroke-dasharray:4 3}
.inspector{position:sticky;top:16px}
.inspector h2{font-size:14px;margin:0 0 8px}
.kv{width:100%;border-collapse:collapse;font-size:12px}
.kv th,.kv td{border-bottom:1px solid var(--line);padding:5px 6px;text-align:left;vertical-align:top;word-break:break-word}
.kv th{color:var(--mut);font-weight:500;width:40%}
.rel-link{display:inline-block;margin:2px 4px 2px 0;padding:2px 7px;border-radius:6px;border:1px solid var(--line);font-size:11px;cursor:pointer;background:var(--lane)}
.rel-link:hover{border-color:var(--accent)}
.section{margin-top:16px}
.section h2{font-size:15px;margin:0 0 10px}
.timeline{width:100%;border-collapse:collapse;font-size:13px}
.timeline th,.timeline td{border-bottom:1px solid var(--line);padding:7px 8px;text-align:left;vertical-align:top}
.timeline th{color:var(--mut);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
.timeline tr.clickrow{cursor:pointer}.timeline tr.clickrow:hover{background:var(--lane)}
.tabs{display:flex;gap:8px;margin-bottom:8px}
pre.raw{background:var(--lane);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;max-height:420px;margin:0;white-space:pre}
.mut{color:var(--mut)}.hidden{display:none}
</style>
</head>
<body>
<header>
  <div class="top-row">
    <h1>VAP Task Lineage <code>${escHtml(taskId)}</code> ${statusBadge}${signature ? ' <span class="badge ok">SIGNED</span>' : ""}</h1>
    <div class="mut">Offline self-contained export · generated <code>${escHtml(generatedAt)}</code></div>
  </div>
  <p class="goal">${escHtml(summary.goal)}</p>
  <div class="meta">
    <span>Owner: <code>${escHtml(summary.owner)}</code></span>
    <span>Grant: <code>${escHtml(summary.grant_id)}</code></span>
    <span>Contract rev: <code>${summary.contract_revision}</code></span>
    <span>Operations: <code>${summary.operations.total}</code> (${summary.operations.verified} verified, ${summary.operations.unknown} unknown, ${summary.operations.partial} partial, ${summary.operations.failed} failed)</span>
  </div>
</header>
${suspendedBanner}
<main>
  <section class="kpis">
    <div class="card">
      <div class="kpi-title">Operations &amp; Counting Budget</div>
      <div class="kpi-val">${escHtml(opCapStr)}</div>
      <div class="kpi-sub">${summary.operations.verified} verified · ${summary.operations.unknown} unknown · ${summary.operations.failed} failed</div>
    </div>
    <div class="card">
      <div class="kpi-title">Cost Usage</div>
      ${costHtml}
    </div>
    <div class="card">
      <div class="kpi-title">Denied Requests</div>
      <div class="kpi-val">${summary.denials.total} denied${summary.denials.flagged > 0 ? ` · <span style="color:var(--bad)">${summary.denials.flagged} flagged</span>` : ""}</div>
      <div class="kpi-sub">${reasonPills}</div>
    </div>
  </section>

  <section class="workspace">
    <div>
      <div class="toolbar">
        <div class="btn-group" id="stage-filters"></div>
        <div class="btn-group">
          <button type="button" id="zoom-out">-</button>
          <button type="button" id="zoom-reset">100%</button>
          <button type="button" id="zoom-in">+</button>
        </div>
      </div>
      <div class="svg-wrap" id="svg-wrap">
        <svg id="diagram" xmlns="http://www.w3.org/2000/svg"></svg>
      </div>
    </div>

    <aside class="card inspector" id="inspector">
      <h2>Node Details</h2>
      <p class="mut" id="inspector-empty">Click any node in the diagram or timeline to inspect its safe attributes, digests and links.</p>
      <div id="inspector-body" class="hidden"></div>
    </aside>
  </section>

  <section class="card section">
    <h2>Stage-by-Stage Timeline</h2>
    <table class="timeline">
      <thead><tr><th>Time</th><th>Stage</th><th>Kind</th><th>Node</th><th>Summary</th></tr></thead>
      <tbody id="timeline-body"></tbody>
    </table>
  </section>

  <section class="card section">
    <div class="toolbar">
      <div class="tabs">
        <button type="button" class="active" data-tab="mermaid">Mermaid Flowchart</button>
        <button type="button" data-tab="prov">W3C PROV-JSON</button>
      </div>
      <button type="button" id="copy-raw">Copy</button>
    </div>
    <pre class="raw" id="raw-mermaid"></pre>
    <pre class="raw hidden" id="raw-prov"></pre>
  </section>
</main>

<script type="application/json" id="vap-lineage-data">${payload}</script>
<script>
(function(){
  "use strict";
  var data = JSON.parse(document.getElementById("vap-lineage-data").textContent);
  var prov = data.prov || {};
  var STAGES = [
    { id: "authority", label: "1. Authority" },
    { id: "intent", label: "2. Intent" },
    { id: "plan", label: "3. Plan" },
    { id: "gate", label: "4. Gate" },
    { id: "execution", label: "5. Execution" },
    { id: "outcome", label: "6. Outcome" },
    { id: "denied", label: "Denied" }
  ];
  var nodes = new Map();
  function addGroup(map, kind) {
    if (!map) return;
    Object.keys(map).forEach(function(id) {
      var attrs = map[id] || {};
      var stage = typeof attrs["vap:stage"] === "string" ? attrs["vap:stage"] : (kind === "agent" ? "authority" : "outcome");
      var label = typeof attrs["prov:label"] === "string" ? attrs["prov:label"] : id;
      var time = attrs["prov:startTime"] || attrs["vap:created_at"] || attrs["vap:observed_at"] || attrs["vap:evaluated_at"] || attrs["vap:generated_at"] || "";
      nodes.set(id, { id: id, kind: kind, stage: stage, label: label, time: String(time), attrs: attrs });
    });
  }
  addGroup(prov.agent, "agent");
  addGroup(prov.entity, "entity");
  addGroup(prov.activity, "activity");

  var edges = [];
  function addEdges(map, fromKey, toKey, rel) {
    if (!map) return;
    Object.keys(map).forEach(function(k) {
      var r = map[k];
      if (r && nodes.has(r[fromKey]) && nodes.has(r[toKey])) {
        edges.push({ from: r[fromKey], to: r[toKey], rel: rel });
      }
    });
  }
  addEdges(prov.actedOnBehalfOf, "prov:responsible", "prov:delegate", "actedOnBehalfOf");
  addEdges(prov.wasAttributedTo, "prov:agent", "prov:entity", "attributed");
  addEdges(prov.used, "prov:entity", "prov:activity", "used");
  addEdges(prov.wasGeneratedBy, "prov:activity", "prov:entity", "generated");
  addEdges(prov.wasDerivedFrom, "prov:usedEntity", "prov:generatedEntity", "derived");
  addEdges(prov.wasAssociatedWith, "prov:agent", "prov:activity", "associated");

  var activeStage = "all";
  var selectedId = null;
  var zoom = 1;

  function nodeTone(n) {
    var a = n.attrs;
    if (n.stage === "denied" || a["vap:flagged"] === true) return { fill: "var(--bad-bg)", stroke: "var(--bad)" };
    if (a["vap:outcome"] === "unknown" || a["vap:execution_status"] === "unknown") return { fill: "var(--unk-bg)", stroke: "var(--unk)" };
    if (a["vap:outcome"] === "verified" || a["vap:verified_complete"] === true || a["vap:result"] === "pass") return { fill: "var(--ok-bg)", stroke: "var(--ok)" };
    if (a["vap:outcome"] === "failed" || a["vap:outcome"] === "verification_failed" || a["vap:result"] === "fail" || a["vap:decision"] === "denied") return { fill: "var(--bad-bg)", stroke: "var(--bad)" };
    if (a["vap:outcome"] === "partially_applied" || a["vap:outcome"] === "completed_unverified" || a["vap:verified_complete"] === false) return { fill: "var(--warn-bg)", stroke: "var(--warn)" };
    return { fill: "var(--card)", stroke: "var(--line)" };
  }

  function trunc(s, n) { return s.length > n ? s.slice(0, n - 1) + "\u2026" : s; }

  var NS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs) {
    var el = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function(k) { el.setAttribute(k, String(attrs[k])); });
    return el;
  }

  function renderDiagram() {
    var svg = document.getElementById("diagram");
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var visibleStages = STAGES.filter(function(st) {
      if (activeStage !== "all" && st.id !== activeStage) return false;
      var hasAny = false;
      nodes.forEach(function(n) { if (n.stage === st.id) hasAny = true; });
      return hasAny;
    });
    var colW = 240, colGap = 24, nodeW = 216, nodeH = 54, nodeGap = 14, padX = 16, padY = 44;
    var pos = new Map();
    var maxH = 260;

    visibleStages.forEach(function(st, ci) {
      var list = [];
      nodes.forEach(function(n) { if (n.stage === st.id) list.push(n); });
      list.sort(function(a, b) { return a.time < b.time ? -1 : a.time > b.time ? 1 : a.id.localeCompare(b.id); });
      var x = padX + ci * (colW + colGap);
      var laneH = Math.max(180, padY + list.length * (nodeH + nodeGap) + 16);
      if (laneH + 24 > maxH) maxH = laneH + 24;

      svg.appendChild(svgEl("rect", { x: x, y: 12, width: colW, height: laneH, rx: 10, fill: "var(--lane)", stroke: "var(--line)" }));
      var title = svgEl("text", { x: x + 12, y: 32, fill: "var(--mut)", "font-size": 11, "font-weight": 700 });
      title.textContent = st.label.toUpperCase() + " (" + list.length + ")";
      svg.appendChild(title);

      list.forEach(function(n, ri) {
        pos.set(n.id, { x: x + 12, y: 12 + padY + ri * (nodeH + nodeGap), w: nodeW, h: nodeH, node: n });
      });
    });

    var totalW = Math.max(600, padX * 2 + visibleStages.length * (colW + colGap));
    svg.setAttribute("width", String(totalW));
    svg.setAttribute("height", String(maxH));
    svg.style.transform = "scale(" + zoom + ")";

    // Edges layer
    var edgeLayer = svgEl("g", {});
    edges.forEach(function(e) {
      var a = pos.get(e.from), b = pos.get(e.to);
      if (!a || !b || e.from === e.to) return;
      // Avoid cluttering with self-stage association edges unless connected to selected node
      if (e.rel === "associated" && selectedId !== e.from && selectedId !== e.to) return;
      var x1 = a.x + a.w, y1 = a.y + a.h / 2;
      var x2 = b.x, y2 = b.y + b.h / 2;
      if (x2 < x1) { x1 = a.x; x2 = b.x + b.w; }
      var cx = (x1 + x2) / 2;
      var d = "M" + x1 + "," + y1 + " C" + cx + "," + y1 + " " + cx + "," + y2 + " " + x2 + "," + y2;
      var cls = "edge";
      if (a.node.stage === "denied" || b.node.stage === "denied") cls += " denied";
      if (selectedId && (e.from === selectedId || e.to === selectedId)) cls += " highlight";
      edgeLayer.appendChild(svgEl("path", { d: d, class: cls }));
    });
    svg.appendChild(edgeLayer);

    // Nodes layer
    pos.forEach(function(p) {
      var n = p.node;
      var tone = nodeTone(n);
      var g = svgEl("g", { class: "node" + (selectedId === n.id ? " selected" : "") });
      g.appendChild(svgEl("rect", { x: p.x, y: p.y, width: p.w, height: p.h, fill: tone.fill, stroke: tone.stroke }));
      var kindTxt = svgEl("text", { x: p.x + 10, y: p.y + 17, fill: "var(--mut)", "font-size": 10, "font-weight": 600 });
      kindTxt.textContent = String(n.attrs["prov:type"] || n.kind).replace(/^vap:|^prov:/, "");
      g.appendChild(kindTxt);
      var lbl = svgEl("text", { x: p.x + 10, y: p.y + 37, fill: "var(--fg)", "font-size": 12, "font-weight": 600 });
      lbl.textContent = trunc(n.label, 28);
      g.appendChild(lbl);
      g.addEventListener("click", function() { selectNode(n.id); });
      svg.appendChild(g);
    });
  }

  function selectNode(id) {
    selectedId = id;
    renderDiagram();
    var n = nodes.get(id);
    var empty = document.getElementById("inspector-empty");
    var body = document.getElementById("inspector-body");
    while (body.firstChild) body.removeChild(body.firstChild);
    if (!n) { empty.classList.remove("hidden"); body.classList.add("hidden"); return; }
    empty.classList.add("hidden");
    body.classList.remove("hidden");

    var title = document.createElement("div");
    title.style.fontWeight = "700";
    title.style.marginBottom = "4px";
    title.textContent = n.label;
    body.appendChild(title);

    var idEl = document.createElement("div");
    idEl.className = "mut";
    idEl.style.marginBottom = "10px";
    var code = document.createElement("code");
    code.textContent = n.id + " (" + n.kind + " · " + n.stage + ")";
    idEl.appendChild(code);
    body.appendChild(idEl);

    var tbl = document.createElement("table");
    tbl.className = "kv";
    Object.keys(n.attrs).sort().forEach(function(k) {
      if (k === "prov:label") return;
      var tr = document.createElement("tr");
      var th = document.createElement("th");
      th.textContent = k;
      var td = document.createElement("td");
      var v = n.attrs[k];
      td.textContent = Array.isArray(v) ? v.join(", ") : typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
      tr.appendChild(th);
      tr.appendChild(td);
      tbl.appendChild(tr);
    });
    body.appendChild(tbl);

    var rels = edges.filter(function(e) { return e.from === id || e.to === id; });
    if (rels.length > 0) {
      var h = document.createElement("div");
      h.className = "kpi-title";
      h.style.marginTop = "12px";
      h.textContent = "Connected Nodes (" + rels.length + ")";
      body.appendChild(h);
      var seen = new Set();
      rels.forEach(function(e) {
        var otherId = e.from === id ? e.to : e.from;
        if (seen.has(otherId)) return;
        seen.add(otherId);
        var other = nodes.get(otherId);
        if (!other) return;
        var chip = document.createElement("span");
        chip.className = "rel-link";
        chip.textContent = (e.from === id ? "\u2192 " : "\u2190 ") + trunc(other.label, 34);
        chip.addEventListener("click", function() { selectNode(otherId); });
        body.appendChild(chip);
      });
    }
  }

  // Stage filter buttons
  var filterBar = document.getElementById("stage-filters");
  [{ id: "all", label: "All stages" }].concat(STAGES).forEach(function(st) {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = st.label;
    if (st.id === "all") b.className = "active";
    b.addEventListener("click", function() {
      activeStage = st.id;
      Array.prototype.forEach.call(filterBar.children, function(c) { c.classList.remove("active"); });
      b.classList.add("active");
      renderDiagram();
    });
    filterBar.appendChild(b);
  });

  // Zoom controls
  function setZoom(z) {
    zoom = Math.max(0.5, Math.min(2, Math.round(z * 10) / 10));
    document.getElementById("zoom-reset").textContent = Math.round(zoom * 100) + "%";
    document.getElementById("diagram").style.transform = "scale(" + zoom + ")";
  }
  document.getElementById("zoom-in").addEventListener("click", function() { setZoom(zoom + 0.1); });
  document.getElementById("zoom-out").addEventListener("click", function() { setZoom(zoom - 0.1); });
  document.getElementById("zoom-reset").addEventListener("click", function() { setZoom(1); });

  // Timeline
  var timelineBody = document.getElementById("timeline-body");
  var timed = [];
  nodes.forEach(function(n) { if (n.time) timed.push(n); });
  timed.sort(function(a, b) { return a.time < b.time ? -1 : a.time > b.time ? 1 : a.id.localeCompare(b.id); });
  timed.forEach(function(n) {
    var tr = document.createElement("tr");
    tr.className = "clickrow";
    var cols = [
      n.time,
      n.stage,
      String(n.attrs["prov:type"] || n.kind).replace(/^vap:|^prov:/, ""),
      n.label,
      String(n.attrs["vap:denial_reason"] || n.attrs["vap:outcome"] || n.attrs["vap:resolution"] || n.attrs["vap:gate_result"] || n.attrs["vap:preview_summary"] || "")
    ];
    cols.forEach(function(text, i) {
      var td = document.createElement("td");
      if (i === 0) { var c = document.createElement("code"); c.textContent = text; td.appendChild(c); }
      else td.textContent = text;
      tr.appendChild(td);
    });
    tr.addEventListener("click", function() { selectNode(n.id); });
    timelineBody.appendChild(tr);
  });

  // Raw tabs
  var rawMermaid = document.getElementById("raw-mermaid");
  var rawProv = document.getElementById("raw-prov");
  rawMermaid.textContent = data.mermaid || "";
  rawProv.textContent = JSON.stringify(prov, null, 2);
  var activeTab = "mermaid";
  document.querySelectorAll("[data-tab]").forEach(function(btn) {
    btn.addEventListener("click", function() {
      activeTab = btn.getAttribute("data-tab");
      document.querySelectorAll("[data-tab]").forEach(function(x) { x.classList.toggle("active", x === btn); });
      rawMermaid.classList.toggle("hidden", activeTab !== "mermaid");
      rawProv.classList.toggle("hidden", activeTab !== "prov");
    });
  });
  document.getElementById("copy-raw").addEventListener("click", function() {
    var text = activeTab === "mermaid" ? rawMermaid.textContent : rawProv.textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(function(){});
  });

  renderDiagram();
})();
</script>
</body>
</html>
`;
}
