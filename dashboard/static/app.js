/* NetWatch-RCA dashboard: views, charts and routing.
   No framework and no chart library. Every value from the CSVs is inserted
   with textContent (never innerHTML), because it is data, not markup. */

"use strict";

const view = document.getElementById("view");
const tipEl = document.getElementById("tip");
const SVG_NS = "http://www.w3.org/2000/svg";

const state = {
  meta: null,
  condition: "idle",
  sessionFilters: { fault: "", condition: "", outcome: "", q: "" },
  sessionSort: { key: "started", dir: -1 },
};

const FAULT_VAR = {
  normal: "--f-normal",
  inter_switch_link_failure: "--f-link",
  high_latency: "--f-latency",
  packet_loss: "--f-loss",
  bandwidth_limitation: "--f-bw",
};

const CONDITION_LABEL = { idle: "Idle", tcp: "TCP", udp: "UDP" };

/* ------------------------------------------------------------------ */
/* DOM helpers                                                         */
/* ------------------------------------------------------------------ */

function appendKids(el, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function setAttrs(el, attrs) {
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2), value);
    } else if (key === "text") {
      el.textContent = value;
    } else {
      el.setAttribute(key, value === true ? "" : value);
    }
  }
}

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  return appendKids(el, kids);
}

function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  setAttrs(el, attrs);
  return appendKids(el, kids);
}

/* ------------------------------------------------------------------ */
/* formatting                                                          */
/* ------------------------------------------------------------------ */

function faultLabel(fault) {
  if (!fault) return "—";
  const labels = (state.meta && state.meta.faults) || {};
  return labels[fault] || fault.replace(/_/g, " ");
}

function faultColor(fault) {
  return `var(${FAULT_VAR[fault] || "--f-normal"})`;
}

function faultTag(fault, extra) {
  return h("span", { class: "fault", "data-fault": fault }, h("span", { class: "sw" }), faultLabel(fault), extra || null);
}

function pct(r, digits) {
  if (!r || r.pct === null || r.pct === undefined) return "—";
  const d = digits !== undefined ? digits : r.pct % 1 === 0 ? 0 : 1;
  return `${r.pct.toFixed(d)}%`;
}

function fmtNumber(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a < 1) return v.toFixed(2);
  if (a < 10) return v.toFixed(1);
  return Math.round(v).toLocaleString("en-GB");
}

function fmtValue(v, unit) {
  if (v === null || v === undefined) return "—";
  const n = fmtNumber(v);
  if (unit === "%") return `${n}%`;
  if (!unit) return n;
  return `${n} ${unit}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtDate(ts, withYear) {
  if (!ts) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(ts);
  if (!m) return ts;
  const date = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}${withYear ? " " + m[1] : ""}`;
  return `${date}, ${m[4]}:${m[5]}`;
}

function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return "—";
  const sec = Math.round(seconds);
  if (sec < 90) return `${sec} s`;
  return `${Math.floor(sec / 60)} min ${sec % 60} s`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many || one + "s"}`;
}

/* ------------------------------------------------------------------ */
/* tooltip                                                             */
/* ------------------------------------------------------------------ */

function showTip(lines, x, y) {
  tipEl.replaceChildren();
  lines.forEach((line, i) => {
    if (!line) return;
    tipEl.appendChild(h(i === 0 ? "b" : "div", { class: i > 1 ? "tip-sub" : null }, line));
    if (i === 0) tipEl.appendChild(document.createElement("br"));
  });
  tipEl.hidden = false;
  const pad = 14;
  const rect = tipEl.getBoundingClientRect();
  let left = x + pad;
  let top = y + pad;
  if (left + rect.width > window.innerWidth - 8) left = x - rect.width - pad;
  if (top + rect.height > window.innerHeight - 8) top = y - rect.height - pad;
  tipEl.style.left = `${Math.max(8, left)}px`;
  tipEl.style.top = `${Math.max(8, top)}px`;
}

function hideTip() {
  tipEl.hidden = true;
}

function withTip(el, lines) {
  el.addEventListener("pointermove", (e) => showTip(lines, e.clientX, e.clientY));
  el.addEventListener("pointerleave", hideTip);
  el.addEventListener("focus", () => {
    const r = el.getBoundingClientRect();
    showTip(lines, r.left + r.width / 2, r.top + r.height / 2);
  });
  el.addEventListener("blur", hideTip);
  if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "0");
  el.setAttribute("aria-label", lines.filter(Boolean).join(". "));
  return el;
}

/* ------------------------------------------------------------------ */
/* data access                                                         */
/* ------------------------------------------------------------------ */

async function api(path) {
  const res = await fetch(path, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return res.json();
}

/* ------------------------------------------------------------------ */
/* shared pieces                                                       */
/* ------------------------------------------------------------------ */

function sectionHead(title, sub) {
  return h("div", { class: "section-head" }, h("h2", null, title), sub ? h("p", null, sub) : null);
}

function binClass(prefix, share) {
  if (share === null || share === undefined) return `${prefix === "h" ? "hn" : "g0"}`;
  if (share <= 0.0001) return `${prefix}0`;
  return `${prefix}${Math.min(6, Math.max(1, Math.ceil(share * 6)))}`;
}

function scaleLegend(prefix, lowText, highText) {
  const steps = h("span", { class: "scale-steps", "aria-hidden": "true" });
  for (let i = 0; i <= 6; i++) steps.appendChild(h("span", { class: `${prefix}${i}` }));
  return h("div", { class: "scale" }, lowText, steps, highText);
}

function faultLegend(faults) {
  return h("div", { class: "legend" }, faults.map((f) => faultTag(f)));
}

function verdict(predicted, actual, diagnosed) {
  if (!diagnosed || !predicted) return h("span", { class: "verdict none" }, "not analysed");
  const ok = predicted === actual;
  return h(
    "span",
    { class: `verdict ${ok ? "ok" : "miss"}`, title: ok ? "Matches the injected fault" : "Does not match the injected fault" },
    h("span", { "aria-hidden": "true" }, ok ? "✓" : "✗"),
    h("span", { class: "sr-only" }, ok ? "correct:" : "wrong:"),
    faultLabel(predicted)
  );
}

function setNav(name) {
  document.querySelectorAll("[data-nav]").forEach((a) => {
    a.classList.toggle("active", a.dataset.nav === name);
    if (a.dataset.nav === name) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
}

function showError(err) {
  view.replaceChildren(
    h("div", { class: "empty" },
      h("p", null, "The dashboard could not load its data."),
      h("p", { class: "small" }, String(err && err.message ? err.message : err)),
      h("p", { class: "small" }, "Check that the Flask server is running and that the CSV files exist in data/ and logs/."))
  );
}

/* ------------------------------------------------------------------ */
/* charts                                                              */
/* ------------------------------------------------------------------ */

function niceMax(v) {
  if (!v || v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/* Horizontal dot plot, one row per fault: median dot, min–max whisker,
   vertical reference line at the healthy value. */
function dotPlot(metric, conditionLabel) {
  const rows = metric.values;
  const W = 520, labelW = 122, rightPad = 70, rowH = 30, top = 26, bottom = 28;
  const H = top + rows.length * rowH + bottom;
  const x0 = labelW, x1 = W - rightPad;
  const isLog = metric.scale === "log";

  const nums = [];
  rows.forEach((r) => [r.value, r.min, r.max].forEach((v) => { if (v !== null && v !== undefined) nums.push(v); }));

  let lo, hi, ticks, xs;
  if (isLog) {
    const pos = nums.filter((v) => v > 0);
    const mn = pos.length ? Math.min(...pos) : 0.1;
    const mx = pos.length ? Math.max(...pos) : 1;
    lo = Math.pow(10, Math.floor(Math.log10(mn)));
    hi = Math.pow(10, Math.ceil(Math.log10(mx)));
    if (hi <= lo) hi = lo * 10;
    ticks = [];
    for (let t = lo; t <= hi * 1.0001; t *= 10) ticks.push(t);
    const L0 = Math.log10(lo), L1 = Math.log10(hi);
    xs = (v) => x0 + ((Math.log10(Math.max(v, lo)) - L0) / (L1 - L0)) * (x1 - x0);
  } else {
    lo = 0;
    hi = metric.unit === "%" ? 100 : niceMax(Math.max(...nums, 0) * 1.05);
    ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => lo + f * (hi - lo));
    xs = (v) => x0 + ((v - lo) / (hi - lo)) * (x1 - x0);
  }

  const svg = s("svg", {
    viewBox: `0 0 ${W} ${H}`,
    width: "100%",
    role: "img",
    "aria-label": `${metric.label} by fault under ${conditionLabel} traffic`,
  });

  const plotBottom = H - bottom + 4;
  ticks.forEach((t) => {
    const x = xs(t);
    svg.appendChild(s("line", { class: "grid", x1: x, x2: x, y1: top - 8, y2: plotBottom }));
    const label = isLog ? fmtNumber(t) : fmtNumber(t);
    svg.appendChild(s("text", { x, y: plotBottom + 15, "text-anchor": "middle", class: "num" }, label));
  });

  const healthy = rows.find((r) => r.fault === "normal");
  if (healthy && healthy.value !== null) {
    const x = xs(healthy.value);
    svg.appendChild(s("line", { class: "ref", x1: x, x2: x, y1: top - 10, y2: plotBottom }));
    svg.appendChild(s("text", { x, y: top - 14, "text-anchor": "middle", class: "small" }, "healthy"));
  }

  rows.forEach((r, i) => {
    const y = top + i * rowH + rowH / 2;
    const g = s("g", { class: "row" });
    g.appendChild(s("rect", { x: 0, y: y - 4, width: 8, height: 8, rx: 2, style: `fill:${faultColor(r.fault)}` }));
    g.appendChild(s("text", { x: 14, y: y + 4, class: "t-ink" }, faultLabel(r.fault)));

    let tipLines;
    if (r.value === null || r.value === undefined) {
      const msg = r.no_reply_sessions ? "no reply: path down" : "no data";
      g.appendChild(s("text", { x: x0 + 4, y: y + 4, "font-style": "italic" }, msg));
      tipLines = [faultLabel(r.fault), r.no_reply_sessions
        ? `No ping reply in ${plural(r.no_reply_sessions, "session")}, so there is no ${metric.label.toLowerCase()} to plot.`
        : "No measurements for this combination."];
    } else {
      if (r.min !== null && r.max !== null && r.max > r.min) {
        g.appendChild(s("line", {
          x1: xs(r.min), x2: xs(r.max), y1: y, y2: y,
          style: `stroke:${faultColor(r.fault)};stroke-width:2;stroke-linecap:round;opacity:.35`,
        }));
      }
      const cx = xs(r.value);
      g.appendChild(s("circle", { class: "dot", cx, cy: y, r: 5, style: `fill:${faultColor(r.fault)}` }));
      const text = fmtValue(r.value, metric.unit);
      const leftSide = cx > x1 - 10;
      g.appendChild(s("text", {
        x: leftSide ? cx - 10 : cx + 10, y: y + 4, "text-anchor": leftSide ? "end" : "start", class: "t-ink num",
      }, text));
      tipLines = [
        `${text}`,
        `${faultLabel(r.fault)}, median of ${plural(r.sessions, "session")}`,
        r.max > r.min ? `Range across sessions: ${fmtValue(r.min, metric.unit)} – ${fmtValue(r.max, metric.unit)}` : null,
        healthy && healthy.value !== null && r.fault !== "normal" ? `Healthy runs: ${fmtValue(healthy.value, metric.unit)}` : null,
      ];
    }
    const hit = s("rect", { class: "hit", x: 0, y: y - rowH / 2, width: W, height: rowH });
    withTip(hit, tipLines.filter(Boolean));
    g.appendChild(hit);
    svg.appendChild(g);
  });

  return svg;
}

/* Single-colour horizontal bars, square at the baseline, 4px rounded tip. */
function hBars(rows, opts) {
  const W = 460, labelW = 150, rightPad = 56, rowH = 28, thick = 14, top = 6, bottom = 24;
  const H = top + rows.length * rowH + bottom;
  const x0 = labelW, x1 = W - rightPad;
  const top_ = Math.max(...rows.map((r) => r.value || 0));
  const max = opts.max || (opts.integer ? Math.max(4, Math.ceil(top_ / 4) * 4) : niceMax(top_));
  const fmt = (v) => (opts.integer ? String(Math.round(v)) : fmtNumber(v));
  const xs = (v) => x0 + (v / max) * (x1 - x0);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": opts.label });

  [0, 0.25, 0.5, 0.75, 1].forEach((f) => {
    const x = xs(f * max);
    svg.appendChild(s("line", { class: "grid", x1: x, x2: x, y1: top, y2: H - bottom }));
    svg.appendChild(s("text", { x, y: H - bottom + 15, "text-anchor": "middle", class: "num" }, `${fmt(f * max)}${opts.unit || ""}`));
  });
  svg.appendChild(s("line", { class: "axis", x1: x0, x2: x0, y1: top, y2: H - bottom }));

  rows.forEach((r, i) => {
    const yMid = top + i * rowH + rowH / 2;
    const y = yMid - thick / 2;
    svg.appendChild(s("text", { x: x0 - 10, y: yMid + 4, "text-anchor": "end", class: r.strong ? "t-strong" : "t-ink" }, r.label));
    if (r.value === null || r.value === undefined) {
      svg.appendChild(s("text", { x: x0 + 6, y: yMid + 4, "font-style": "italic" }, "no data"));
      return;
    }
    const x = xs(r.value);
    const w = x - x0;
    const rad = Math.min(4, w);
    if (w > 0.5) {
      const d = `M${x0},${y} H${x - rad} A${rad},${rad} 0 0 1 ${x},${y + rad} V${y + thick - rad} A${rad},${rad} 0 0 1 ${x - rad},${y + thick} H${x0} Z`;
      svg.appendChild(s("path", { d, style: "fill:var(--bar)" }));
    }
    svg.appendChild(s("text", { x: x + 6, y: yMid + 4, class: "t-ink num" }, `${fmt(r.value)}${opts.unit || ""}`));
    const hit = s("rect", { class: "hit", x: 0, y: yMid - rowH / 2, width: W, height: rowH });
    withTip(hit, [`${fmt(r.value)}${opts.unit || ""}`, r.label, r.detail]);
    svg.appendChild(hit);
  });
  return svg;
}

/* Bar shape: square at the baseline (x0), 4px rounded data end. */
function barPath(x0, x, y, thick, roundEnd) {
  const w = x - x0;
  if (w <= 0.5) return null;
  const r = roundEnd === false ? 0 : Math.min(4, w, thick / 2);
  return `M${x0},${y} H${x - r} A${r},${r} 0 0 1 ${x},${y + r} V${y + thick - r} A${r},${r} 0 0 1 ${x - r},${y + thick} H${x0} Z`;
}

function legendKeys(keys) {
  return h("div", { class: "chart-legend" }, keys.map((k) =>
    h("span", { class: "key" }, h("i", { class: k.shape || null, style: k.color ? `background:${k.color}` : null }), k.label)));
}

/* Accuracy of the network (held out) and the rules, per traffic condition. */
function accuracyChart(rows) {
  const W = 560, labelW = 64, rightPad = 128, groupH = 54, thick = 13, gap = 3, top = 6, bottom = 24;
  const H = top + rows.length * groupH + bottom;
  const x0 = labelW, x1 = W - rightPad;
  const xs = (v) => x0 + (v / 100) * (x1 - x0);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": "Diagnosis accuracy by method and traffic condition" });

  [0, 25, 50, 75, 100].forEach((t) => {
    svg.appendChild(s("line", { class: "grid", x1: xs(t), x2: xs(t), y1: top, y2: H - bottom }));
    svg.appendChild(s("text", { x: xs(t), y: H - bottom + 15, "text-anchor": "middle", class: "num" }, `${t}%`));
  });

  rows.forEach((r, i) => {
    const gy = top + i * groupH + groupH / 2;
    svg.appendChild(s("text", { x: x0 - 10, y: gy + 4, "text-anchor": "end", class: "t-strong" }, CONDITION_LABEL[r.condition] || r.condition));
    const net = r.cv_accuracy || r.bn_accuracy;
    if (!net && !r.rule_accuracy) {
      const noBase = r.skipped.find((k) => k.kind === "no_baseline" && k.count);
      svg.appendChild(s("text", { x: x0 + 8, y: gy + 4, "font-style": "italic" },
        noBase ? `not diagnosed: no healthy ${CONDITION_LABEL[r.condition]} baseline` : "not diagnosed"));
      return;
    }
    const series = [
      { v: net, color: "var(--m-net)", name: r.cv_accuracy ? "Bayesian Network, held-out sessions" : "Bayesian Network, training data" },
      { v: r.rule_accuracy, color: "var(--m-rules)", name: "Rule-based diagnosis" },
    ];
    series.forEach((ser, j) => {
      const y = gy - thick - gap / 2 + j * (thick + gap);
      if (!ser.v) return;
      const x = xs(ser.v.pct);
      const d = barPath(x0, x, y, thick);
      if (d) svg.appendChild(s("path", { d, style: `fill:${ser.color}` }));
      svg.appendChild(s("text", { x: x + 6, y: y + thick - 2, class: "t-ink num" },
        `${pct(ser.v)}  (${ser.v.numerator}/${ser.v.denominator})`));
      const hit = s("rect", { class: "hit", x: 0, y, width: W, height: thick + gap });
      withTip(hit, [pct(ser.v), `${ser.name}, ${CONDITION_LABEL[r.condition]} traffic`,
        `${ser.v.numerator} of ${ser.v.denominator} sessions named the injected fault`]);
      svg.appendChild(hit);
    });
  });
  return h("div", null,
    legendKeys([
      { color: "var(--m-net)", label: "Bayesian Network (on held-out sessions)" },
      { color: "var(--m-rules)", label: "Rule-based diagnosis" },
    ]),
    svg);
}

/* Sessions collected per traffic condition, split into diagnosed / not analysed. */
function coverageChart(rows) {
  const W = 560, labelW = 64, rightPad = 16, rowH = 54, thick = 20, top = 6;
  const H = top + rows.length * rowH;
  const x0 = labelW, x1 = W - rightPad;
  const max = Math.max(1, ...rows.map((r) => r.collected));
  const xs = (n) => x0 + (n / max) * (x1 - x0);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": "Sessions diagnosed and not analysed, per traffic condition" });

  rows.forEach((r, i) => {
    const y = top + i * rowH + 4;
    const yMid = y + thick / 2;
    svg.appendChild(s("text", { x: x0 - 10, y: yMid + 4, "text-anchor": "end", class: "t-strong" }, CONDITION_LABEL[r.condition] || r.condition));
    const skipped = r.collected - r.diagnosed;
    const xd = xs(r.diagnosed);
    if (r.diagnosed) {
      const d = barPath(x0, xd, y, thick, skipped === 0);
      if (d) svg.appendChild(s("path", { d, style: "fill:var(--bar)" }));
      if (xd - x0 > 92) svg.appendChild(s("text", { x: x0 + 8, y: yMid + 4, style: "fill:var(--surface);font-weight:600" }, `${r.diagnosed} diagnosed`));
    }
    if (skipped) {
      const start = r.diagnosed ? xd + 2 : x0;
      const d = barPath(start, xs(r.collected), y, thick);
      if (d) svg.appendChild(s("path", { d, style: "fill:var(--g2)" }));
    }
    const reasons = r.skipped.filter((k) => k.count).map((k) => `${k.count} ${k.label.toLowerCase()}`);
    const caption = skipped
      ? `${r.diagnosed} of ${r.collected} diagnosed · not analysed: ${reasons.join(", ")}`
      : `all ${r.collected} sessions diagnosed`;
    svg.appendChild(s("text", { x: x0, y: y + thick + 15, class: "small" }, caption));
    const hit = s("rect", { class: "hit", x: 0, y: y - 4, width: W, height: rowH });
    withTip(hit, [`${r.diagnosed} of ${r.collected} diagnosed`, `${CONDITION_LABEL[r.condition]} traffic`, skipped ? `Not analysed: ${reasons.join(", ")}` : null].filter(Boolean));
    svg.appendChild(hit);
  });
  return h("div", null,
    legendKeys([{ color: "var(--bar)", label: "Diagnosed" }, { color: "var(--g2)", label: "Not analysed" }]),
    svg);
}

/* Every reading in one session: one row per host pair, one dot per reading,
   with a tick at that pair's anomaly threshold. */
function readingsStrip(rows, metric, fault) {
  const isLog = metric.metric !== "packet_loss_pct";
  const W = 640, labelW = 124, rightPad = 120, rowH = 24, groupH = 26, top = 6, bottom = 26;
  const x0 = labelW, x1 = W - rightPad;

  const nums = [];
  rows.forEach((r) => {
    r.values.forEach((v) => { if (v !== null) nums.push(v); });
    if (r.threshold !== null && r.threshold !== undefined) nums.push(r.threshold);
    if (r.healthy !== null && r.healthy !== undefined) nums.push(r.healthy);
  });
  let xs, ticks;
  if (isLog) {
    const pos = nums.filter((v) => v > 0);
    const lo = Math.pow(10, Math.floor(Math.log10(pos.length ? Math.min(...pos) : 0.1)));
    let hi = Math.pow(10, Math.ceil(Math.log10(pos.length ? Math.max(...pos) : 1)));
    if (hi <= lo) hi = lo * 10;
    ticks = [];
    for (let t = lo; t <= hi * 1.0001; t *= 10) ticks.push(t);
    xs = (v) => x0 + ((Math.log10(Math.max(v, lo)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (x1 - x0);
  } else {
    ticks = [0, 25, 50, 75, 100];
    xs = (v) => x0 + (v / 100) * (x1 - x0);
  }

  const groups = [[true, "Crosses Switch1–Switch2"], [false, "Stays on one switch"]]
    .map(([cross, title]) => ({ title, rows: rows.filter((r) => r.cross_switch === cross) }))
    .filter((g) => g.rows.length);
  const H = top + groups.reduce((a, g) => a + groupH + g.rows.length * rowH, 0) + bottom;
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": `${metric.label} readings for every host pair` });

  ticks.forEach((t) => {
    svg.appendChild(s("line", { class: "grid", x1: xs(t), x2: xs(t), y1: top, y2: H - bottom }));
    svg.appendChild(s("text", { x: xs(t), y: H - bottom + 15, "text-anchor": "middle", class: "num" }, isLog ? fmtNumber(t) : `${t}%`));
  });

  let y = top;
  groups.forEach((g) => {
    svg.appendChild(s("text", { x: 0, y: y + 17, class: "small" }, g.title));
    y += groupH;
    g.rows.forEach((r) => {
      const yMid = y + rowH / 2;
      svg.appendChild(s("text", { x: 0, y: yMid + 4, class: "t-ink", style: "font-family:var(--mono);font-size:11.5px" }, r.path.replace("->", " → ")));
      const hasT = r.threshold !== null && r.threshold !== undefined;
      if (hasT) {
        svg.appendChild(s("line", { x1: xs(r.threshold), x2: xs(r.threshold), y1: yMid - 8, y2: yMid + 8, style: "stroke:var(--ink-2);stroke-width:2" }));
      }
      const valid = r.values.filter((v) => v !== null);
      const missing = r.values.length - valid.length;
      valid.forEach((v, k) => {
        const off = (k - (valid.length - 1) / 2) * 2.5;
        svg.appendChild(s("circle", { class: "dot", cx: xs(v), cy: yMid + off, r: 4.5, style: `fill:${faultColor(fault)}` }));
      });
      if (missing) {
        svg.appendChild(s("text", { x: x1 + 10, y: yMid + 4, "font-style": "italic" },
          valid.length ? `+${missing} no reply` : `no reply (${missing}/${r.values.length})`));
      }
      const above = hasT ? valid.filter((v) => v > r.threshold).length : null;
      const hit = s("rect", { class: "hit", x: 0, y, width: W, height: rowH });
      withTip(hit, [
        r.path.replace("->", " → "),
        valid.length ? `Readings: ${valid.map((v) => fmtValue(v, metric.unit)).join(", ")}` : "No reading returned",
        missing && valid.length ? `${missing} reading(s) got no reply` : null,
        hasT ? `Threshold ${fmtValue(r.threshold, metric.unit)}: ${above} of ${valid.length} above` : "No threshold for this traffic",
        r.healthy !== null && r.healthy !== undefined ? `Healthy runs: ${fmtValue(r.healthy, metric.unit)}` : null,
      ].filter(Boolean));
      svg.appendChild(hit);
      y += rowH;
    });
  });
  return svg;
}

/* The four-host topology, with the inter-switch link drawn by fault. */
function topology(fault, ports) {
  const W = 360, H = 210;
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": `Network topology during a ${faultLabel(fault)} run` });
  const sw1 = { x: 120, y: 100 }, sw2 = { x: 240, y: 100 };
  const hosts = [
    { name: "Host1", x: 36, y: 42, sw: sw1 }, { name: "Host2", x: 36, y: 158, sw: sw1 },
    { name: "Host3", x: 324, y: 42, sw: sw2 }, { name: "Host4", x: 324, y: 158, sw: sw2 },
  ];
  hosts.forEach((ho) => svg.appendChild(s("line", { class: "wire", x1: ho.x, y1: ho.y, x2: ho.sw.x, y2: ho.sw.y })));

  const color = fault === "normal" ? "var(--rule-strong)" : faultColor(fault);
  const linkStyle = `stroke:${color};stroke-width:3;stroke-linecap:round`;
  const left = sw1.x + 34, right = sw2.x - 34, mid = (left + right) / 2;
  if (fault === "inter_switch_link_failure") {
    svg.appendChild(s("line", { x1: left, y1: 100, x2: mid - 10, y2: 100, style: linkStyle }));
    svg.appendChild(s("line", { x1: mid + 10, y1: 100, x2: right, y2: 100, style: linkStyle }));
    svg.appendChild(s("path", { d: `M${mid - 5},95 L${mid + 5},105 M${mid + 5},95 L${mid - 5},105`, style: `stroke:${color};stroke-width:2.2;stroke-linecap:round;fill:none` }));
  } else {
    svg.appendChild(s("line", { x1: left, y1: 100, x2: right, y2: 100, style: linkStyle }));
  }
  const linkText = {
    normal: "50 Mbit/s",
    inter_switch_link_failure: "link down",
    high_latency: "+100 ms ±10 ms",
    packet_loss: "10% loss",
    bandwidth_limitation: "capped at 5 Mbit/s",
  }[fault] || "";
  svg.appendChild(s("text", { x: mid, y: 128, "text-anchor": "middle", class: "t-ink" }, linkText));

  [["Switch1", sw1], ["Switch2", sw2]].forEach(([name, p]) => {
    svg.appendChild(s("rect", { class: "node sw-node", x: p.x - 34, y: p.y - 15, width: 68, height: 30, rx: 3 }));
    svg.appendChild(s("text", { x: p.x, y: p.y + 4, "text-anchor": "middle", class: "t-ink" }, name));
  });
  hosts.forEach((ho) => {
    svg.appendChild(s("rect", { class: "node", x: ho.x - 30, y: ho.y - 12, width: 60, height: 24, rx: 3 }));
    svg.appendChild(s("text", { x: ho.x, y: ho.y + 4, "text-anchor": "middle", class: "t-ink" }, ho.name));
  });

  const caption = h("div", { class: "small muted", style: "margin-top:8px" },
    ports.map((p) => h("div", null,
      h("span", { class: "mono" }, p.port.split(":")[1]), " reported down in ",
      `${p.down} of ${p.readings} readings`)));
  return h("div", null, svg, caption);
}

/* Bayesian Network structure diagram for the method page. */
function bnDiagram(symptoms) {
  const W = 520, H = 190;
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": "Bayesian Network: the fault type points to each of the five symptoms" });
  const root = { x: W / 2, y: 30 };
  const step = W / symptoms.length;
  symptoms.forEach((sym, i) => {
    const x = step * i + step / 2, y = 140;
    svg.appendChild(s("line", { class: "wire", x1: root.x, y1: root.y + 16, x2: x, y2: y - 22, style: "stroke-width:1.2" }));
    svg.appendChild(s("path", { d: `M${x},${y - 20} l-4,-8 l8,0 z`, style: "fill:var(--rule-strong)" }));
    svg.appendChild(s("rect", { class: "node", x: x - step / 2 + 6, y: y - 18, width: step - 12, height: 48, rx: 3 }));
    const words = sym.label.split(" ");
    const half = Math.ceil(words.length / 2);
    [words.slice(0, half).join(" "), words.slice(half).join(" ")].forEach((line, j) => {
      if (line) svg.appendChild(s("text", { x, y: y + 2 + j * 15, "text-anchor": "middle", class: "t-ink", style: "font-size:11.5px" }, line));
    });
  });
  svg.appendChild(s("rect", { class: "node sw-node", x: root.x - 60, y: root.y - 16, width: 120, height: 32, rx: 3 }));
  svg.appendChild(s("text", { x: root.x, y: root.y + 5, "text-anchor": "middle", class: "t-strong" }, "Fault type"));
  return svg;
}

/* ------------------------------------------------------------------ */
/* overview                                                            */
/* ------------------------------------------------------------------ */

function conditionFilter(onChange) {
  const seg = h("div", { class: "seg", role: "group", "aria-label": "Traffic condition" });
  state.meta.conditions.forEach((c) => {
    seg.appendChild(h("button", {
      type: "button",
      "aria-pressed": String(c === state.condition),
      onclick: () => { if (c !== state.condition) { state.condition = c; onChange(); } },
    }, CONDITION_LABEL[c] || c));
  });
  return seg;
}

function statTile(opts) {
  return h("div", { class: `stat${opts.hero ? " hero" : ""}` },
    h("div", { class: "stat-label" }, opts.label),
    h("div", { class: `stat-value${opts.empty ? " stat-empty" : ""}` }, opts.value),
    h("div", { class: "stat-sub" }, opts.sub),
    opts.flag ? h("div", { class: "stat-flag" }, opts.flag) : null);
}

function kpiRow(k, cond) {
  const c = CONDITION_LABEL[cond];
  const tiles = [];
  if (k.cv_accuracy) {
    tiles.push(statTile({
      hero: true, label: "Correct on unseen sessions, Bayesian Network", value: pct(k.cv_accuracy),
      sub: `${k.cv_accuracy.numerator} of ${k.cv_accuracy.denominator} ${c} sessions named correctly while held out of training (5-fold cross-validation)`,
      flag: k.bn_accuracy && k.bn_accuracy.pct !== k.cv_accuracy.pct
        ? `${pct(k.bn_accuracy)} when scored on its own training data` : null,
    }));
  } else if (k.bn_accuracy) {
    tiles.push(statTile({
      hero: true, label: "Correct diagnoses, Bayesian Network", value: pct(k.bn_accuracy),
      sub: `${k.bn_accuracy.numerator} of ${k.bn_accuracy.denominator} diagnosed ${c} sessions named the injected fault`,
      flag: "Scored on the same sessions it learned from. Run train_bayesian_network.py for a held-out score",
    }));
  } else {
    tiles.push(statTile({
      hero: true, label: "Correct diagnoses, Bayesian Network", value: "—", empty: true,
      sub: `No ${c} session has been diagnosed: there is no healthy ${c} baseline to set thresholds from.`,
    }));
  }
  if (k.rule_accuracy) {
    tiles.push(statTile({
      label: "Correct diagnoses, rules", value: pct(k.rule_accuracy),
      sub: `${k.rule_accuracy.numerator} of ${k.rule_accuracy.denominator} sessions. ` +
        (k.rules_disagree ? `The two methods disagree on ${plural(k.rules_disagree, "session")}` : "Both methods always agree"),
    }));
  } else {
    tiles.push(statTile({ label: "Correct diagnoses, rules", value: "—", empty: true, sub: "Needs diagnosed sessions" }));
  }
  tiles.push(k.detection
    ? statTile({
      label: "Faulty sessions detected", value: pct(k.detection),
      sub: `${k.detection.numerator} of ${k.detection.denominator} held-out fault sessions had at least one flagged reading`,
    })
    : statTile({ label: "Faulty sessions detected", value: "—", empty: true, sub: `Detection has not been evaluated for ${c} traffic` }));
  tiles.push(k.false_alarm_measurement
    ? statTile({
      label: "Healthy readings wrongly flagged", value: pct(k.false_alarm_measurement, 1),
      sub: `${k.false_alarm_measurement.numerator} of ${k.false_alarm_measurement.denominator} readings from healthy test runs`,
      flag: k.false_alarm_session && k.false_alarm_session.pct === 100
        ? `Every healthy test run (${k.false_alarm_session.numerator} of ${k.false_alarm_session.denominator}) had at least one`
        : null,
    })
    : statTile({ label: "Healthy readings wrongly flagged", value: "—", empty: true, sub: `No healthy ${c} baseline to test against` }));
  tiles.push(statTile({
    label: "Sessions diagnosed", value: `${k.diagnosed} / ${k.collected}`,
    sub: k.collected - k.diagnosed
      ? `${plural(k.collected - k.diagnosed, "session")} collected under ${c} traffic but not yet analysed`
      : `Every ${c.toLowerCase()} session has a diagnosis`,
  }));
  return h("div", { class: "stats" }, tiles);
}

function pipelineStrip(steps) {
  return h("div", { class: "pipeline" }, steps.map((p) => h("div", { class: "pipe-step" },
    h("div", { class: "pipe-name" }, p.step),
    h("div", { class: "pipe-value" }, p.value.toLocaleString("en-GB"), h("span", { class: "pipe-unit" }, p.unit)),
    h("div", { class: "pipe-file" }, p.file),
    h("div", { class: "pipe-detail" }, p.detail))));
}

function fingerprintTable(fp) {
  if (!fp.rows.length) return h("div", { class: "empty" }, "No symptom data for this traffic condition. Symptoms are only built for idle sessions.");
  const head = h("tr", null, h("th", null, "Fault (sessions)"),
    fp.symptoms.map((sym) => h("th", { class: "col" }, sym.label)));
  const body = fp.rows.map((row) => h("tr", null,
    h("th", { class: "row" }, faultTag(row.fault, h("span", { class: "muted num" }, ` (${row.sessions})`))),
    row.cells.map((cell, i) => {
      const known = cell.yes + cell.no;
      const share = known ? cell.yes / known : null;
      const td = h("td", { class: `cell ${binClass("h", share)}` },
        known ? `${cell.yes} / ${known}` : "—",
        cell.unknown ? h("small", null, `${cell.unknown} unmeasured`) : null);
      withTip(td, [
        known ? `${cell.yes} of ${known} sessions` : "Not measurable",
        `${fp.symptoms[i].label} during ${faultLabel(row.fault)}`,
        cell.unknown ? `${plural(cell.unknown, "session")} had too few valid readings to decide` : null,
      ].filter(Boolean));
      return td;
    })));
  return h("div", null,
    h("div", { class: "table-wrap" }, h("table", { class: "grid-table" }, h("thead", null, head), h("tbody", null, body))),
    scaleLegend("h", "symptom absent", "present in every session"));
}

function confusionTable(conf, which, title) {
  const labels = conf.labels;
  const matrix = conf[which];
  const head = h("tr", null, h("th", null, h("span", { class: "small" }, "Injected ↓   Diagnosed →")),
    labels.map((l) => h("th", { class: "col" }, faultLabel(l))));
  const body = labels.map((actual, i) => {
    const total = matrix[i].reduce((a, b) => a + b, 0);
    return h("tr", null, h("th", { class: "row" }, faultTag(actual)),
      labels.map((pred, j) => {
        const n = matrix[i][j];
        const td = h("td", { class: `cell ${n ? binClass("g", total ? n / total : 0) : "g0"}` }, n ? String(n) : "·");
        withTip(td, [
          plural(n, "session"),
          `Injected ${faultLabel(actual)}, diagnosed as ${faultLabel(pred)}`,
          i === j ? "Correct" : n ? "Misdiagnosis" : null,
        ].filter(Boolean));
        return td;
      }));
  });
  return h("div", { class: "card" }, h("h3", null, title),
    h("div", { class: "table-wrap" }, h("table", { class: "grid-table" }, h("thead", null, head), h("tbody", null, body))));
}

function impactTable(impact) {
  const head = h("tr", null, h("th", null, "Fault"), h("th", { class: "num" }, "Sessions"),
    impact.metrics.map((m) => h("th", { class: "num" }, `${m.label} (${m.unit})`)));
  const body = impact.faults.map((f, i) => h("tr", null,
    h("td", null, faultTag(f.fault)), h("td", { class: "num" }, String(f.sessions)),
    impact.metrics.map((m) => {
      const v = m.values[i];
      return h("td", { class: "num" }, v.value === null ? (v.no_reply_sessions ? "no reply" : "—") : fmtValue(v.value, m.unit === "%" ? "%" : ""));
    })));
  return h("div", { class: "table-wrap" }, h("table", null, h("thead", null, head), h("tbody", null, body)));
}

function impactSection(impact, cond) {
  if (!impact.metrics.length || !impact.faults.length) {
    return h("div", { class: "empty" }, "No measurements for this traffic condition.");
  }
  const panels = h("div", { class: "panels" }, impact.metrics.map((m) => h("div", { class: "panel" },
    h("h3", null, m.label),
    h("div", { class: "panel-sub" }, m.scale === "log" ? `${m.unit}, log scale` : m.unit),
    dotPlot(m, CONDITION_LABEL[cond]))));
  const tableBox = h("div", { hidden: true }, impactTable(impact));
  const toggle = h("button", {
    type: "button", class: "toggle-link",
    onclick: () => {
      const show = tableBox.hidden;
      tableBox.hidden = !show;
      panels.hidden = show;
      toggle.textContent = show ? "Show as chart" : "Show as table";
    },
  }, "Show as table");
  return h("div", null,
    h("div", { class: "filters", style: "justify-content:space-between" },
      faultLegend(impact.faults.map((f) => f.fault)), toggle),
    panels, tableBox,
    impact.has_healthy ? null : h("p", { class: "small muted", style: "margin-top:10px" },
      `There is no healthy ${CONDITION_LABEL[cond]} baseline, so these values have no reference line.`));
}

function coverageTable(cov, cond) {
  const head = h("tr", null, h("th", null, "Fault"),
    cov.conditions.map((c) => h("th", { class: "num", style: c === cond ? "color:var(--ink)" : null }, CONDITION_LABEL[c])));
  const body = cov.rows.map((row) => h("tr", null, h("td", null, faultTag(row.fault)),
    row.cells.map((cell) => {
      const td = h("td", { class: "num", style: cell.condition === cond ? "background:var(--wash)" : null },
        cell.collected ? `${cell.diagnosed} / ${cell.collected}` : "—");
      withTip(td, [
        cell.collected ? `${cell.diagnosed} of ${cell.collected} diagnosed` : "Nothing collected",
        `${faultLabel(row.fault)} under ${CONDITION_LABEL[cell.condition]} traffic`,
      ]);
      return td;
    })));
  return h("div", null,
    h("table", null, h("thead", null, head), h("tbody", null, body)),
    h("p", { class: "small muted", style: "margin-top:8px" }, "Each cell: sessions diagnosed / sessions collected."));
}

function notesList(notes) {
  if (!notes.length) return h("p", { class: "muted" }, "No data issues found.");
  return h("ul", { class: "notes" }, notes.map((n) => h("li", { class: n.level },
    h("div", { class: "n-title" }, n.title), h("div", { class: "n-body" }, n.body))));
}

async function renderOverview() {
  setNav("overview");
  const existing = view.querySelector("[data-view='overview']");
  if (existing) existing.classList.add("loading-dim");
  else view.replaceChildren(h("p", { class: "loading" }, "Loading results…"));

  const data = await api(`/api/overview?condition=${encodeURIComponent(state.condition)}`);
  const k = data.kpis;
  const cond = data.condition;
  const healthyRtt = data.impact.metrics.find((m) => m.metric === "rtt_avg_ms");
  const rttNote = (() => {
    if (!healthyRtt) return null;
    const hv = healthyRtt.values.find((v) => v.fault === "normal");
    const lv = healthyRtt.values.find((v) => v.fault === "high_latency");
    if (!hv || !lv || hv.value === null || lv.value === null) return null;
    return `A healthy ${CONDITION_LABEL[cond].toLowerCase()} ping takes about ${fmtValue(hv.value, "ms")}; with injected delay it takes about ${fmtValue(lv.value, "ms")}, which is why round-trip time and jitter use a log scale.`;
  })();

  const page = h("div", { "data-view": "overview" },
    h("p", { class: "lede" },
      "A small simulated network was broken on purpose in four different ways, under three kinds of background traffic. " +
      "Each run was measured, compared with healthy runs, reduced to five symptoms and then diagnosed. " +
      "This page shows how well the system named the fault, and where it has not been tested yet."),

    h("section", { class: "section", style: "margin-top:8px" },
      sectionHead("From measurements to a diagnosis", "Each stage of the pipeline reads the file produced by the stage before it."),
      pipelineStrip(data.pipeline)),

    h("section", { class: "section" },
      sectionHead("Results across traffic conditions",
        "How often each method named the injected fault, and how many of the collected sessions could be diagnosed at all."),
      h("div", { class: "two-col" },
        h("div", { class: "card" }, h("h3", null, "Diagnosis accuracy"), accuracyChart(data.by_condition)),
        h("div", { class: "card" }, h("h3", null, "Sessions diagnosed"), coverageChart(data.by_condition)))),

    h("section", { class: "section" },
      h("div", { class: "filters" },
        h("span", { class: "filter-label" }, "Traffic during the run"),
        conditionFilter(renderOverview),
        h("span", { class: "filter-hint" }, data.condition_info)),
      h("p", { class: "small muted", style: "margin:0 0 14px" }, "Everything below shows only the selected traffic condition."),
      kpiRow(k, cond)),

    h("section", { class: "section" },
      sectionHead("What each fault looks like",
        "Rows are faults, columns are the five symptoms the diagnosis uses. Each cell counts the sessions where the symptom was present. Because every fault produces a different pattern, the network can tell them apart."),
      h("div", { class: "with-note" },
        fingerprintTable(data.fingerprint),
        h("aside", { class: "note" },
          h("p", null, h("strong", null, "When does a symptom count? "),
            "A symptom is ‘present’ when at least half of one host pair’s readings break the healthy limit (mean + 3 standard deviations of healthy runs under the same traffic)."),
          h("p", null, "Link failure stands out: the port goes down and pings stop returning, so loss and reachability light up while round-trip time often cannot be measured at all.")))),

    h("section", { class: "section" },
      sectionHead("Did it name the right fault?",
        "The injected fault (rows) against the diagnosis (columns) for both methods. Correct answers sit on the diagonal; anything off it would be a misdiagnosis."),
      data.confusion
        ? h("div", null,
          h("div", { class: "two-col" },
            confusionTable(data.confusion, "bn",
              data.confusion.bn_source === "cross_validated" ? "Bayesian Network, on held-out sessions" : "Bayesian Network"),
            confusionTable(data.confusion, "rules", "Rule-based diagnosis")),
          h("aside", { class: "note", style: "margin-top:16px;max-width:780px" },
            data.confusion.bn_source === "cross_validated"
              ? h("p", null, h("strong", null, "How the network was scored. "),
                "Each session was predicted by a network trained on the other four-fifths of the data (5-fold cross-validation), so these are answers for sessions it had not seen. The rules need no training, so they are shown as they are.")
              : h("p", null, h("strong", null, "Read this with care. "),
                `The network was trained and scored on the same ${k.diagnosed} sessions. Run scripts/train_bayesian_network.py to get a held-out score.`),
            k.rules_disagree
              ? h("p", null, `The methods disagree on ${plural(k.rules_disagree, "session")} here. The rules stop at the first symptom that matches, so one stray symptom (such as jitter that is a little high on a busy but healthy network) is enough to change their answer. The network weighs all five symptoms together.`)
              : h("p", null, `Every confidence is ${k.confidence_values.map((c) => c.toFixed(2)).join(", ")}: with this few sessions the faults leave perfectly separable symptoms, so this shows that the classes are distinct rather than how the model copes with ambiguous runs.`)))
        : h("div", { class: "empty" }, `No ${CONDITION_LABEL[cond]} sessions have been diagnosed, so there is nothing to compare.`)),

    h("section", { class: "section" },
      sectionHead("How hard each fault hits the network",
        "Median value per session across the eight host pairs whose traffic crosses the Switch1–Switch2 link (the link every fault targets). Dots are the median across sessions; the faint line spans the lowest to highest session."),
      h("div", null,
        impactSection(data.impact, cond),
        h("aside", { class: "note", style: "margin-top:18px;max-width:780px" },
          rttNote ? h("p", null, rttNote) : null,
          h("p", null, "Packet loss leaves latency almost untouched, and high latency causes no loss: each fault moves a different measurement."),
          cond !== "idle" ? h("p", null, "The traffic panel uses the transmit counter on port Switch1-eth3, because it is the only throughput measure present in both the healthy and the fault files.") : null))),

    h("section", { class: "section" },
      sectionHead("What has been analysed so far", "Data collected versus data that has been through the full diagnosis, and anything in the files worth knowing about."),
      h("div", { class: "two-col" }, coverageTable(data.coverage, cond), notesList(data.notes)))
  );
  view.replaceChildren(page);
}

/* ------------------------------------------------------------------ */
/* session list                                                        */
/* ------------------------------------------------------------------ */

function outcomeOf(row) {
  if (!row.diagnosed) return "pending";
  return row.bn_correct ? "correct" : "wrong";
}

async function renderSessions() {
  setNav("sessions");
  view.replaceChildren(h("p", { class: "loading" }, "Loading sessions…"));
  const rows = await api("/api/sessions");
  const f = state.sessionFilters;

  const faults = state.meta.fault_order.filter((x) => rows.some((r) => r.fault === x));
  const select = (key, label, options) => h("label", { class: "filter-label" }, label, " ",
    h("select", {
      onchange: (e) => { f[key] = e.target.value; draw(); },
    }, options.map(([value, text]) => h("option", { value, selected: f[key] === value }, text))));

  const count = h("span", { class: "filter-hint" });
  const tbody = h("tbody");

  const columns = [
    { key: "started", label: "Started" },
    { key: "fault", label: "Injected fault", sort: (r) => state.meta.fault_order.indexOf(r.fault) },
    { key: "condition", label: "Traffic" },
    { key: "duration", label: "Length", num: true, sort: (r) => r.duration_seconds || r.span_seconds || 0 },
    { key: "samples", label: "Rounds", num: true, sort: (r) => r.samples || 0 },
    { key: "anomaly_count", label: "Flagged", num: true, sort: (r) => (r.anomaly_count === null ? -1 : r.anomaly_count) },
    { key: "bn", label: "Network says", sort: (r) => outcomeOf(r) },
    { key: "rules", label: "Rules say", sort: (r) => (r.diagnosed ? (r.rule_correct ? "correct" : "wrong") : "pending") },
  ];

  const headRow = h("tr");
  columns.forEach((col) => {
    const th = h("th", { class: col.num ? "num" : null, scope: "col" });
    const btn = h("button", {
      type: "button", class: "toggle-link", style: "text-decoration:none;font-weight:600;color:inherit",
      onclick: () => {
        const sort = state.sessionSort;
        sort.dir = sort.key === col.key ? -sort.dir : 1;
        sort.key = col.key;
        draw();
      },
    }, col.label);
    th.appendChild(btn);
    headRow.appendChild(th);
  });

  function draw() {
    const q = f.q.trim().toLowerCase();
    let list = rows.filter((r) =>
      (!f.fault || r.fault === f.fault) &&
      (!f.condition || r.condition === f.condition) &&
      (!f.outcome || outcomeOf(r) === f.outcome) &&
      (!q || r.experiment_id.toLowerCase().includes(q)));

    const col = columns.find((c) => c.key === state.sessionSort.key) || columns[0];
    const key = col.sort || ((r) => r[col.key] || "");
    list = list.slice().sort((a, b) => {
      const va = key(a), vb = key(b);
      return (va > vb ? 1 : va < vb ? -1 : 0) * state.sessionSort.dir;
    });
    headRow.querySelectorAll("th").forEach((th, i) => {
      th.setAttribute("aria-sort", columns[i].key === state.sessionSort.key
        ? (state.sessionSort.dir > 0 ? "ascending" : "descending") : "none");
    });

    count.textContent = `Showing ${plural(list.length, "session")} of ${rows.length}`;
    tbody.replaceChildren(...list.map((r) => {
      const href = `#/session/${encodeURIComponent(r.experiment_id)}`;
      const tr = h("tr", { onclick: (e) => { if (e.target.tagName !== "A") location.hash = href; } },
        h("td", null, h("a", { href }, fmtDate(r.started)), h("div", { class: "id" }, r.experiment_id)),
        h("td", null, faultTag(r.fault)),
        h("td", null, CONDITION_LABEL[r.condition] || r.condition),
        h("td", { class: "num" }, fmtDuration(r.duration_seconds || r.span_seconds)),
        h("td", { class: "num" }, r.samples === null ? "—" : String(r.samples)),
        h("td", { class: "num" }, r.anomaly_count === null ? (r.condition === "idle" && r.mode === "experiment" ? "not run" : "—") : String(r.anomaly_count)),
        h("td", null, verdict(r.predicted_fault, r.fault, r.diagnosed)),
        h("td", null, verdict(r.rule_based_root_cause, r.fault, r.diagnosed)));
      return tr;
    }));
    if (!list.length) tbody.replaceChildren(h("tr", null, h("td", { colspan: String(columns.length), class: "muted" }, "No sessions match these filters.")));
  }

  const search = h("input", {
    type: "search", placeholder: "Search experiment ID", value: f.q, "aria-label": "Search experiment ID",
    oninput: (e) => { f.q = e.target.value; draw(); },
  });

  view.replaceChildren(h("div", null,
    h("h1", null, "Sessions"),
    h("p", { class: "muted", style: "max-width:760px" },
      "Every measured run, healthy or faulty. A session is one run of main.py: start traffic, optionally inject a fault, measure, restore. Open one to see what happened inside it."),
    h("div", { class: "filters", style: "margin:18px 0 12px" },
      select("fault", "Fault", [["", "All"], ...faults.map((x) => [x, faultLabel(x)])]),
      select("condition", "Traffic", [["", "All"], ...state.meta.conditions.map((c) => [c, CONDITION_LABEL[c]])]),
      select("outcome", "Diagnosis", [["", "All"], ["correct", "Correct"], ["wrong", "Wrong"], ["pending", "Not analysed"]]),
      search, count),
    h("div", { class: "table-wrap" }, h("table", { class: "data-table" }, h("thead", null, headRow), tbody)),
    h("p", { class: "small muted", style: "margin-top:10px" },
      "Rounds: how many times all twelve host pairs were pinged. Flagged: readings in anomalies.csv. ‘not run’ means the session is newer than the last anomaly detection run.")));
  draw();
}

/* ------------------------------------------------------------------ */
/* session detail                                                      */
/* ------------------------------------------------------------------ */

function severity(cell) {
  const { metric, value, healthy, missing, samples } = cell;
  if ((metric === "rtt_avg_ms" || metric === "jitter_ms") && value === null) return missing && samples ? 1 : null;
  if (value === null || value === undefined) return null;
  if (metric === "packet_loss_pct") return Math.min(1, value / 30);
  if (metric === "path_reachability") return Math.min(1, (100 - value) / 100);
  if (healthy === null || healthy === undefined || healthy <= 0) return null;
  const ratio = value / healthy;
  if (ratio <= 1.5) return 0;
  return Math.min(1, Math.log10(ratio) / 2.5);
}

function heatTable(detail) {
  const metrics = detail.metrics;
  const head = h("tr", null, h("th", null, "Host pair"), metrics.map((m) => h("th", { class: "col" }, `${m.label} (${m.unit})`)));
  const body = [];
  [[true, "Crosses the Switch1–Switch2 link"], [false, "Stays on one switch"]].forEach(([cross, title]) => {
    const rows = detail.heat.filter((r) => r.cross_switch === cross);
    if (!rows.length) return;
    body.push(h("tr", { class: "group" }, h("td", { colspan: String(metrics.length + 1) }, title)));
    rows.forEach((row) => body.push(h("tr", null,
      h("th", { class: "row mono" }, row.path.replace("->", " → ")),
      row.cells.map((cell, i) => {
        const m = metrics[i];
        const noReply = cell.value === null && cell.missing && cell.samples;
        const text = noReply ? "no reply" : fmtValue(cell.value, m.unit === "%" ? "%" : "");
        const td = h("td", { class: `cell ${binClass("h", severity(cell))}` }, text);
        withTip(td, [
          noReply ? "No reply" : fmtValue(cell.value, m.unit),
          `${m.label}, ${row.path.replace("->", " → ")}, median of ${plural(cell.samples, "reading")}`,
          cell.healthy !== null && cell.healthy !== undefined ? `Healthy runs: ${fmtValue(cell.healthy, m.unit)}` : "No healthy reference for this traffic",
          cell.threshold !== null && cell.threshold !== undefined ? `Anomaly threshold: ${fmtValue(cell.threshold, m.unit)}` : null,
        ].filter(Boolean));
        return td;
      }))));
  });
  return h("div", null,
    h("div", { class: "table-wrap" }, h("table", { class: "grid-table" }, h("thead", null, head), h("tbody", null, body))),
    scaleLegend("h", "like healthy runs", "far from healthy"),
    detail.has_healthy_reference ? null
      : h("p", { class: "small muted" }, "No healthy baseline exists for this traffic condition, so latency cells are left uncoloured."));
}

function readingsSection(detail) {
  const metrics = [
    { metric: "rtt_avg_ms", label: "Round-trip time", unit: "ms" },
    { metric: "jitter_ms", label: "Jitter", unit: "ms" },
    { metric: "packet_loss_pct", label: "Packet loss", unit: "%" },
  ];
  let current = metrics[0];
  const holder = h("div", { style: "max-width:760px" });
  const seg = h("div", { class: "seg small", role: "group", "aria-label": "Measurement" });
  const draw = () => {
    seg.querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-pressed", String(metrics[i] === current)));
    holder.replaceChildren(readingsStrip(detail.readings[current.metric], current, detail.session.fault));
  };
  metrics.forEach((m) => seg.appendChild(h("button", { type: "button", onclick: () => { current = m; draw(); } }, m.label)));
  draw();
  return h("div", null,
    h("div", { class: "chart-head" },
      legendKeys([
        { color: faultColor(detail.session.fault), shape: "dot", label: "one reading" },
        { shape: "tick", label: detail.has_thresholds ? "anomaly threshold" : "no threshold for this traffic" },
      ]),
      seg),
    h("div", { class: "panel-sub" }, "Round-trip time and jitter on a log scale; loss from 0 to 100 %."),
    holder);
}

function anomalySection(detail) {
  const s0 = detail.session;
  if (!detail.anomaly_groups.length) {
    const why = !detail.has_thresholds
      ? `Anomaly detection skips ${CONDITION_LABEL[s0.condition] || s0.condition} sessions, because there are no healthy thresholds for that traffic yet.`
      : s0.fault === "normal"
        ? "Healthy baseline sessions are not passed through anomaly detection."
        : "No flagged readings. This session may be newer than the last run of threshold_detector.py.";
    return h("p", { class: "muted" }, why);
  }
  const groups = h("table", null,
    h("thead", null, h("tr", null, h("th", null, "Measurement"), h("th", { class: "num" }, "Readings"), h("th", null, "Where"), h("th", null, "Reason"))),
    h("tbody", null, detail.anomaly_groups.map((g) => h("tr", null,
      h("td", { class: "mono" }, g.metric),
      h("td", { class: "num" }, String(g.count)),
      h("td", { class: "small" }, g.entities.map((e) => e.replace("->", "→")).join(", ")),
      h("td", { class: "small muted" }, g.reason)))));
  const raw = h("details", null,
    h("summary", null, `Show all ${detail.anomalies.length} flagged readings`),
    h("div", { class: "table-wrap", style: "margin-top:8px" }, h("table", null,
      h("thead", null, h("tr", null, ["Time", "Entity", "Measurement", "Value", "Threshold", "Reason"].map((t) => h("th", null, t)))),
      h("tbody", null, detail.anomalies.map((a) => h("tr", null,
        h("td", { class: "num small" }, (a.timestamp || "").slice(11)),
        h("td", { class: "mono" }, a.entity_name),
        h("td", { class: "mono" }, a.metric_name),
        h("td", { class: "num" }, a.metric_value === "" || a.metric_value === null ? "—" : `${a.metric_value} ${a.unit || ""}`),
        h("td", { class: "num" }, a.threshold === "" || a.threshold === null ? "—" : a.threshold),
        h("td", { class: "small muted" }, a.anomaly_reason)))))));
  const bars = hBars(detail.anomaly_groups.map((g) => ({
    label: g.metric, value: g.count,
    detail: `${plural(g.count, "flagged reading")} on ${g.entities.length} ${g.entities.length === 1 ? "entity" : "entities"}`,
  })), { label: "Flagged readings by measurement", integer: true });
  return h("div", null,
    h("div", { style: "max-width:620px;margin-bottom:14px" }, bars),
    groups, raw);
}

async function renderSession(id) {
  setNav("sessions");
  view.replaceChildren(h("p", { class: "loading" }, "Loading session…"));
  let detail;
  try {
    detail = await api(`/api/session/${encodeURIComponent(id)}`);
  } catch (err) {
    view.replaceChildren(h("div", null, h("a", { class: "back", href: "#/sessions" }, "← All sessions"),
      h("div", { class: "empty", style: "margin-top:16px" }, `No session called ${id} was found.`)));
    return;
  }
  const ss = detail.session;
  const fi = detail.fault_info || {};

  const verdictRows = [
    ["Actually injected", faultTag(ss.fault)],
    ["Bayesian Network said", ss.diagnosed
      ? h("span", null, verdict(ss.predicted_fault, ss.fault, true),
        h("span", { class: "muted small" }, `  confidence ${(ss.bn_confidence * 100).toFixed(0)}%`))
      : verdict(null, null, false)],
    ["Rule-based diagnosis said", verdict(ss.rule_based_root_cause, ss.fault, ss.diagnosed)],
  ];
  if (ss.cv_predicted) {
    verdictRows.splice(2, 0, ["Network, with this session held out", h("span", null,
      verdict(ss.cv_predicted, ss.fault, true),
      h("span", { class: "muted small" }, `  fold ${ss.cv_fold}, confidence ${(ss.cv_confidence * 100).toFixed(0)}%`))]);
  }

  const diagnosisCard = h("div", { class: "card" },
    h("h3", null, "Diagnosis"),
    h("table", { class: "verdict-table" }, h("tbody", null, verdictRows.map(([k, v]) => h("tr", null, h("th", { scope: "row" }, k), h("td", null, v))))),
    ss.diagnosed
      ? h("div", { style: "margin-top:12px" }, h("div", { class: "small muted" }, "Evidence the rules cited"),
        h("ul", { class: "evidence" }, ss.evidence.map((e) => h("li", null, e))))
      : h("p", { class: "small muted", style: "margin-top:12px" }, ss.not_diagnosed_reason));

  const symptomCard = h("div", { class: "card" },
    h("h3", null, "Symptoms"),
    detail.symptoms.some((sym) => ss[sym.key])
      ? h("ul", { class: "symptoms" }, detail.symptoms.map((sym) => {
        const v = (ss[sym.key] || "").toLowerCase();
        return h("li", null,
          h("span", { class: `sym-state ${v}` }, v === "unknown" ? "unknown" : v || "—"),
          h("span", null, sym.label, h("span", { class: "sym-help" }, sym.help)));
      }))
      : h("p", { class: "muted small" }, "Symptoms were not computed for this session, because it is not in bn_dataset.csv."));

  view.replaceChildren(h("div", null,
    h("a", { class: "back", href: "#/sessions" }, "← All sessions"),
    h("div", { class: "session-title" },
      h("h1", { class: "fault", "data-fault": ss.fault, style: "gap:12px" }, h("span", { class: "sw", style: "width:14px;height:14px" }), faultLabel(ss.fault)),
      h("span", { class: "id" }, ss.experiment_id)),
    h("div", { class: "meta-line" },
      h("span", null, "Traffic ", h("b", null, CONDITION_LABEL[ss.condition] || ss.condition)),
      h("span", null, "Started ", h("b", null, fmtDate(ss.started, true))),
      h("span", null, "Ran ", h("b", null, fmtDuration(ss.duration_seconds || ss.span_seconds))),
      h("span", null, "Measurement rounds ", h("b", null, ss.samples === null ? "—" : String(ss.samples))),
      ss.status ? h("span", null, "Status ", h("b", null, ss.status)) : null,
      ss.target ? h("span", null, "Target ", h("b", null, ss.target)) : null),
    h("div", { class: "injected", "data-fault": ss.fault },
      h("div", null, h("strong", null, "What was done. "), fi.injected || ""),
      fi.mechanism ? h("div", { class: "small muted", style: "margin-top:4px" }, h("code", null, fi.mechanism)) : null,
      h("div", { class: "small muted", style: "margin-top:4px" }, `Background traffic: ${detail.condition_info}`)),

    h("section", { class: "section" },
      sectionHead("What the system concluded", "The two diagnosis methods, and the symptoms they were given."),
      h("div", { class: "two-col" }, diagnosisCard, symptomCard)),

    h("section", { class: "section" },
      sectionHead("Where it showed up",
        "Every fault targets the link between the two switches, so only host pairs that cross it should change. Each cell is that pair’s median over the session, coloured by how far it sits from healthy runs."),
      h("div", { class: "topo-wrap" }, topology(ss.fault, detail.ports), heatTable(detail))),

    h("section", { class: "section" },
      sectionHead("Every reading in this session",
        "One row per host pair and one dot per measurement round. The tick marks that pair’s anomaly threshold: dots to the right of it were flagged."),
      readingsSection(detail)),

    h("section", { class: "section" },
      sectionHead("Flagged readings", "Readings that broke a healthy limit or reported a down state (from anomalies.csv)."),
      anomalySection(detail))));
}

/* ------------------------------------------------------------------ */
/* method page                                                         */
/* ------------------------------------------------------------------ */

function methodComparison(rows, active) {
  const methods = [...new Set(rows.map((r) => r.method))];
  const name = { mean_3std: "Mean + 3σ", mad: "Median + MAD", percentile_95: "95th percentile" };
  const conditions = [...new Set(rows.map((r) => r.traffic_condition))];
  const panels = [];
  conditions.forEach((cond) => {
    const fp = methods.map((m) => {
      const r = rows.find((x) => x.method === m && x.traffic_condition === cond &&
        x.result_type === "healthy_false_positive_rate" && x.evaluation_level === "measurement");
      return { label: `${name[m] || m}${m === active ? " (in use)" : ""}`, strong: m === active, value: r ? r.rate_percent : null,
        detail: r ? `${r.items_flagged} of ${r.items_tested} healthy readings flagged` : null };
    });
    const det = methods.map((m) => {
      const rs = rows.filter((x) => x.method === m && x.traffic_condition === cond && x.result_type === "fault_detection_coverage");
      const tested = rs.reduce((a, r) => a + r.items_tested, 0);
      const flagged = rs.reduce((a, r) => a + r.items_flagged, 0);
      const missed = rs.filter((r) => r.items_flagged < r.items_tested).map((r) => `${faultLabel(r.category)} ${r.items_flagged}/${r.items_tested}`);
      return { label: `${name[m] || m}${m === active ? " (in use)" : ""}`, strong: m === active,
        value: tested ? (100 * flagged) / tested : null,
        detail: tested ? `${flagged} of ${tested} fault sessions${missed.length ? "; missed: " + missed.join(", ") : ""}` : null };
    });
    panels.push(h("div", { class: "panel" }, h("h3", null, `Healthy readings wrongly flagged, ${CONDITION_LABEL[cond]}`),
      h("div", { class: "panel-sub" }, "lower is better"), hBars(fp, { max: 40, unit: "%", label: `False alarms under ${cond} traffic` })));
    panels.push(h("div", { class: "panel" }, h("h3", null, `Fault sessions detected, ${CONDITION_LABEL[cond]}`),
      h("div", { class: "panel-sub" }, "higher is better"), hBars(det, { max: 100, unit: "%", label: `Detection under ${cond} traffic` })));
  });
  return h("div", { class: "panels" }, panels);
}

async function renderMethod() {
  setNav("method");
  view.replaceChildren(h("p", { class: "loading" }, "Loading…"));
  const m = await api("/api/methods");
  const ratio = Math.round(m.abnormal_ratio * 100);

  const steps = [
    ["Build a small network", "topology/network_topology.py",
      "Four hosts and two Open vSwitch switches in Mininet. Host1 and Host2 hang off Switch1, Host3 and Host4 off Switch2, and every link runs at 50 Mbit/s."],
    ["Run it, sometimes broken", "main.py · scripts/generate_traffic.py · scripts/inject_faults.py",
      "Each session starts idle, TCP or UDP background traffic, optionally injects one of four faults on the inter-switch link, measures for about a minute, then restores the link."],
    ["Measure everything", "telemetry/collect_metrics.py",
      "Roughly every 2 seconds it pings all twelve host pairs (round-trip time, jitter, loss, reachability) and reads interface counters, switch-port status, CPU and memory. Rows are appended to baseline.csv, loaded_baseline.csv or experiments.csv."],
    ["Learn what healthy looks like", "anomaly_detection/calculate_thresholds.py → thresholds.csv",
      `For every traffic condition with a healthy baseline (${m.threshold_conditions.map((c) => CONDITION_LABEL[c]).join(" and ") || "none yet"}), host pair and metric, the healthy runs give a mean and standard deviation. The limit is mean + 3σ.`],
    ["Flag unusual readings", "anomaly_detection/threshold_detector.py → anomalies.csv",
      "Each fault-run reading above its limit is flagged, and so is any port or path reporting a down state."],
    ["Reduce a session to symptoms", "scripts/prepare_bn_dataset.py → bn_dataset.csv",
      `Thousands of readings become five yes/no answers. A symptom is ‘yes’ when at least ${ratio}% of some host pair’s readings are abnormal, and ‘unknown’ when fewer than ${m.min_valid} valid readings exist.`],
    ["Diagnose", "scripts/run_rca.py → rca_results.csv",
      "Two independent methods name the most likely fault: a Bayesian Network and a fixed set of rules."],
  ];

  view.replaceChildren(h("div", null,
    h("h1", null, "How it works"),
    h("p", { class: "lede" }, "How one run of the network becomes a single line of diagnosis, which methods do the deciding, and what the current results can and cannot show."),

    h("section", { class: "section", style: "margin-top:12px" },
      sectionHead("The pipeline, step by step", "Each step is a script in the repository; the dashboard only reads what they write."),
      h("ol", { class: "steps" }, steps.map(([title, file, body]) => h("li", null,
        h("h3", null, title), h("div", { class: "pipe-file", style: "margin-bottom:4px" }, file), h("p", null, body))))),

    h("section", { class: "section" },
      sectionHead("Two ways of diagnosing", "Both read the same five symptoms. Comparing them shows whether the learned model adds anything to plain rules."),
      h("div", { class: "two-col" },
        h("div", { class: "card" },
          h("h3", null, "Bayesian Network"),
          h("p", { class: "small muted" }, "pgmpy DiscreteBayesianNetwork, maximum-likelihood fit, variable-elimination inference."),
          bnDiagram(m.symptoms),
          h("p", { class: "small", style: "margin-top:10px" },
            "From labelled sessions it learns how often each symptom appears with each fault. For a new session it returns the most probable fault given the observed symptoms. Unknown symptoms are left out of the evidence rather than guessed.")),
        h("div", { class: "card" },
          h("h3", null, "Rule-based diagnosis"),
          h("p", { class: "small muted" }, "explain_root_cause() in run_rca.py. The first rule that matches wins."),
          h("ol", { class: "rule-list" },
            h("li", null, "Inter-switch link down → ", h("b", null, "link failure")),
            h("li", null, "High packet loss → ", h("b", null, "packet loss")),
            h("li", null, "Path unreachable → ", h("b", null, "connectivity failure")),
            h("li", null, "High RTT or high jitter → ", h("b", null, "high latency")),
            h("li", null, "No symptoms at all → ", h("b", null, "healthy")),
            h("li", null, "Anything else → ", h("b", null, "insufficient evidence"))),
          h("p", { class: "small", style: "margin-top:10px" },
            "The rules also write the readable evidence shown on each session page. They have no notion of confidence: an answer is either matched or not.")))),

    h("section", { class: "section" },
      sectionHead("Choosing the healthy limit",
        "Three ways of setting thresholds were compared on held-out healthy and faulty sessions (threshold_method_comparison.csv). A lower limit catches more faults but also flags more healthy readings."),
      m.comparison.length ? methodComparison(m.comparison, m.active_method) : h("div", { class: "empty" }, "threshold_method_comparison.csv not found.")),

    h("section", { class: "section" },
      sectionHead("What these results do not show yet"),
      h("ul", { class: "limits" },
        m.cv
          ? h("li", null, h("strong", null, "Held-out accuracy is perfect, but every answer is certain. "),
            `In ${m.cv.folds}-fold cross-validation the network named ${m.cv.overall.numerator} of ${m.cv.overall.denominator} unseen sessions correctly, and every confidence was ${m.cv.confidence_values.map((c) => c.toFixed(2)).join(", ")}. The symptoms of each fault do not overlap in this data, so it has not yet been tested on ambiguous runs.`)
          : h("li", null, h("strong", null, "Accuracy is measured on training data. "),
            "run_rca.py fits the network on all sessions and then diagnoses those same sessions. Run scripts/train_bayesian_network.py to save a held-out score to data/bn_cv_predictions.csv."),
        h("li", null, h("strong", null, "The sample is small. "),
          `${m.rca_sessions} diagnosed sessions in total` + (m.cv ? `: ${m.cv.classes.map((c) => `${c.denominator} ${faultLabel(c.fault).toLowerCase()}`).join(", ")}.` : ".")),
        h("li", null, h("strong", null, `Only ${m.diagnosed_conditions.map((c) => CONDITION_LABEL[c]).join(" and ")} traffic is diagnosed. `),
          "UDP sessions are measured but never reach the RCA stage, because no healthy UDP baseline (data/udp_baseline.csv) has been collected to set thresholds from."),
        h("li", null, h("strong", null, "Bandwidth limitation is not modelled. "),
          "The network knows three faults plus healthy. " + (m.tcp_cross_switch_mbps !== null
            ? `On top of that, the healthy TCP flow crossing the switches only uses about ${fmtNumber(m.tcp_cross_switch_mbps)} Mbit/s, below the 5 Mbit/s cap, so this fault barely changes what is measured.`
            : "")),
        h("li", null, h("strong", null, "Sessions are short. "),
          "Each measurement round pings all twelve host pairs, so a one-minute session holds only a handful of rounds. That is why this dashboard shows medians per session rather than time series.")))));
}

/* ------------------------------------------------------------------ */
/* routing, theme, boot                                                */
/* ------------------------------------------------------------------ */

async function route() {
  hideTip();
  const hash = location.hash.replace(/^#/, "") || "/";
  try {
    if (hash.startsWith("/session/")) await renderSession(decodeURIComponent(hash.slice("/session/".length)));
    else if (hash === "/sessions") await renderSessions();
    else if (hash === "/method") await renderMethod();
    else await renderOverview();
  } catch (err) {
    console.error(err);
    showError(err);
  }
  if (!hash.startsWith("/session/") || !route.lastHash || !route.lastHash.startsWith("/session/")) window.scrollTo(0, 0);
  route.lastHash = hash;
}

function initTheme() {
  const btn = document.getElementById("theme-toggle");
  const order = ["auto", "light", "dark"];
  const label = { auto: "Auto", light: "Light", dark: "Dark" };
  let current = localStorage.getItem("nw-theme") || "auto";
  const apply = () => {
    if (current === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", current);
    btn.textContent = label[current];
    btn.title = `Theme: ${label[current]} (click to change)`;
  };
  btn.addEventListener("click", () => {
    current = order[(order.indexOf(current) + 1) % order.length];
    localStorage.setItem("nw-theme", current);
    apply();
  });
  apply();
}

async function boot() {
  initTheme();
  try {
    state.meta = await api("/api/meta");
  } catch (err) {
    showError(err);
    return;
  }
  document.getElementById("as-of").textContent = state.meta.as_of
    ? `Latest measurement in the data: ${fmtDate(state.meta.as_of, true)}`
    : "";
  window.addEventListener("hashchange", route);
  route();
}

boot();
