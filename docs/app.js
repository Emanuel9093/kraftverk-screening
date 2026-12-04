"use strict";

const CLASS = {
  suitable:     { label: "Suitable",     icon: "✓", color: "var(--good)" },
  uncertain:    { label: "Uncertain",    icon: "?", color: "var(--warn)" },
  unsuitable:   { label: "Unsuitable",   icon: "✕", color: "var(--crit)" },
  not_assessed: { label: "Not assessed", icon: "–", color: "var(--out)" },
};
const PARAM_NAME = { B: "Width (B)", S: "Slope (S)", Q: "Flow (Q)", n: "Roughness (n)",
  kh: "Local depth (deep channel)", kv: "Local velocity" };
const RELEVANCE = { A: "A – investigate first", B: "B – next", C: "C – impounded downstream", D: "D – outside the selection" };
const fmt = (x, d = 2) => (x === null || x === undefined || x === "" || isNaN(Number(x))) ? "–"
  : Number(x).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d });
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const resolve = (c) => c.startsWith("var(") ? css(c.slice(4, -1)) : c;
const ALL_DESC = "Every plant in the selection before anything has been removed.";

let DATA, GEOM = {}, map, markers = {}, currentStep = 6;
let baseLayers, reachLayer = null, reachLegend = null;

// Step at which a site drops out (class unsuitable in step 5 counts as removed there).
const outStep = (s) => s.removed_at_step ?? (s.class === "unsuitable" ? 5 : null);
const isOut = (s, k) => outStep(s) !== null && outStep(s) <= k;

Promise.all([
  fetch("data/results.json").then(r => r.json()),
  fetch("data/geometry.json").then(r => r.ok ? r.json() : {}).catch(() => ({})),
]).then(([data, geom]) => { GEOM = geom; init(data); });

function init(data) {
  DATA = data;
  data.sites.forEach(s => { s.mc = s.mc || { sensitivity: {}, h95_p05_p95: [null, null], v50_p05_p95: [null, null] }; });
  document.getElementById("generated").textContent = data.generated;
  const u = data.config.uncertainty;
  document.getElementById("mc-desc").textContent =
    `${data.config.n_draws.toLocaleString("en-GB")} draws per site: n ∈ [${fmt(u.n[0], 3)}, ${fmt(u.n[1], 3)}], ` +
    `B ±${u.B_rel * 100} %, Q ±${u.Q_rel * 100} %, S ±${u.S_rel * 100} % (uniform distributions).`;
  document.getElementById("measure-table").innerHTML = Object.entries(data.next_measurement_map)
    .map(([p, m]) => `<tr><td>${PARAM_NAME[p]}</td><td>${m}</td></tr>`).join("");
  const b = document.getElementById("demo-banner");
  b.hidden = false;
  b.textContent = `${data.sites.length} hydropower plants from JRC. Flow: measured daily discharge from SMHI ${data.config.flow_period || ""}, scaled to the plant. ` +
    `Width, slope and impoundment: SWORD v17c. Depth and velocity in a local 10 × 20 m zone are not in open data – so no site can be better than uncertain without a measurement.`;
  buildSteps();
  buildMap();
  buildTable();
  setStep(6);
}

// ------------------------------------------------------------------ steps
function buildSteps() {
  const nav = document.getElementById("steps");
  const all = [{ nr: 0, name: "All candidates", description: ALL_DESC }, ...DATA.steps];
  nav.innerHTML = all.map(s => `<button data-step="${s.nr}" aria-pressed="false">${s.nr ? s.nr + ". " : ""}${s.name}</button>`).join("");
  nav.addEventListener("click", e => { const b = e.target.closest("button"); if (b) setStep(+b.dataset.step); });
}

function setStep(k) {
  currentStep = k;
  document.querySelectorAll("#steps button").forEach(b => b.setAttribute("aria-pressed", String(+b.dataset.step === k)));
  const s = DATA.steps.find(x => x.nr === k);
  document.getElementById("step-desc").textContent = s ? s.description : ALL_DESC;
  updateMarkers();
  buildFunnel();
  buildLegend();
  buildRanking();
}

function remainingAfter(k) {
  if (k === 6) return DATA.sites.filter(s => s.class === "uncertain").length;
  return DATA.sites.filter(s => !isOut(s, k)).length;
}

function buildFunnel() {
  const rows = [{ nr: 0, name: "All candidates" }, ...DATA.steps.map(s => ({ nr: s.nr, name: s.nr === 6 ? "6. Uncertain, to measure" : `${s.nr}. ${s.name}` }))];
  const max = DATA.sites.length;
  document.getElementById("funnel").innerHTML = rows.map(r => {
    const n = remainingAfter(r.nr);
    return `<div class="funnel-row ${r.nr === currentStep ? "active" : ""}" data-step="${r.nr}" title="${n} left after: ${r.name}">
      <span class="label">${r.name}</span><div class="bar" style="width:${(n / max) * 100}%"></div><span class="n">${n}</span></div>`;
  }).join("");
  document.querySelectorAll(".funnel-row").forEach(el => el.onclick = () => setStep(+el.dataset.step));
}

// ------------------------------------------------------------------ map
function siteStyle(s, k) {
  if (isOut(s, k)) return { color: resolve("var(--out)"), fillColor: resolve("var(--out)"), fillOpacity: 0.15, radius: 6, weight: 2 };
  const c = k >= 5 ? resolve(CLASS[s.class].color) : resolve("var(--accent)");
  return { color: resolve("var(--surface)"), fillColor: c, fillOpacity: 1, radius: 9, weight: 2 };
}

function buildMap() {
  map = L.map("map", { scrollWheelZoom: true });
  const streets = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors",
  });
  const satellite = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics and the GIS User Community",
  });
  const labels = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Labels © Esri",
  });
  baseLayers = { "Map": streets, "Satellite": satellite };
  streets.addTo(map);
  L.control.layers(baseLayers, { "Place names": labels }, { position: "topright", collapsed: false }).addTo(map);
  DATA.sites.forEach(s => {
    const m = L.circleMarker([s.lat, s.lon], siteStyle(s, currentStep)).addTo(map);
    m.on("click", () => showFactsheet(s.id, { scroll: false }));
    markers[s.id] = m;
  });
  map.fitBounds(L.latLngBounds(DATA.sites.map(s => [s.lat, s.lon])).pad(0.15));
  enablePick();
}

function updateMarkers() {
  DATA.sites.forEach(s => {
    const m = markers[s.id];
    m.setStyle(siteStyle(s, currentStep));
    const out = isOut(s, currentStep);
    const status = out ? `Removed at step ${outStep(s)}: ${s.reason}`
      : currentStep >= 5 ? `${CLASS[s.class].label} – ${s.reason}` : "Remaining";
    m.bindTooltip(`<b>${s.name}</b> (${s.river})<br>${status}`);
    if (!out) m.bringToFront();
  });
}

function buildLegend() {
  const items = currentStep >= 5
    ? ["suitable", "uncertain", "unsuitable"].map(k => `<div><span class="dot ${k}" style="background:${CLASS[k].color}">${CLASS[k].icon}</span>${CLASS[k].label}</div>`)
    : [`<div><span class="dot" style="background:var(--accent)"></span>Remaining</div>`];
  items.push(`<div><span class="dot out">–</span>Removed</div>`);
  document.getElementById("legend").innerHTML = items.join("");
}

// ------------------------------------------------------------------ ranking & table
function buildRanking() {
  const ranked = DATA.sites.filter(s => s.rank).sort((a, b) => a.rank - b.rank);
  const el = document.getElementById("ranking");
  if (!ranked.length) {
    el.innerHTML = `<li class="empty" style="list-style:none;margin-left:-22px">No site passes the screening with the current input. See the table for where they drop out.</li>`;
    return;
  }
  el.innerHTML = ranked.map(s => `<li data-id="${s.id}"><b>${s.name}</b> <span class="pill">${CLASS[s.class].icon} ${CLASS[s.class].label}</span>
    <span class="meta">Relevance ${s.relevance} · ${s.river} · P(velocity) = ${fmt(s.mc.P_velocity)} · depth: ${s.depth_basis}${s.warnings.length ? ` · ⚠ ${s.warnings.length}` : ""}</span>
    <span class="meta">${s.next_measurement ? "Next: " + s.next_measurement.measurement : "Confirm on site"}</span></li>`).join("");
  el.querySelectorAll("li[data-id]").forEach(li => li.onclick = () => showFactsheet(li.dataset.id, { scroll: "map" }));
}

function buildTable() {
  const head = ["Relevance", "Plant", "JRC id", "River", "MW", "Q50", "Q95", "h(Q95) m", "v(Q50) m/s", "P(depth)", "P(velocity)", "P(suitable)", "Class", "Removed at step", "Next measurement"];
  const rows = DATA.sites.map(s => `<tr data-id="${s.id}">
    <td>${s.relevance}</td><td>${s.name}</td><td>${s.jrc_id}</td><td>${s.river}</td><td class="num">${fmt(s.capacity_mw, 0)}</td>
    <td class="num">${fmt(s.Q50, 0)}</td><td class="num">${fmt(s.Q95, 0)}</td>
    <td class="num">${fmt(s.mc.h95_nominal)}</td><td class="num">${fmt(s.mc.v50_nominal)}</td>
    <td class="num">${fmt(s.mc.P_depth)}</td><td class="num">${fmt(s.mc.P_velocity)}</td><td class="num">${fmt(s.mc.P_suitable)}</td>
    <td>${CLASS[s.class].icon} ${CLASS[s.class].label}</td><td>${outStep(s) ? outStep(s) + " – " + s.reason : "–"}</td>
    <td>${s.next_measurement ? PARAM_NAME[s.next_measurement.parameter] : "–"}</td></tr>`).join("");
  const t = document.getElementById("table");
  t.innerHTML = `<thead><tr>${head.map(h => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody>`;
  t.querySelectorAll("tbody tr").forEach(tr => tr.onclick = () => showFactsheet(tr.dataset.id, { scroll: "map" }));
}

// ------------------------------------------------------------------ fact sheet
function showFactsheet(id, opts = { scroll: "sheet" }) {
  const s = DATA.sites.find(x => x.id === id);
  const c = DATA.config.criteria;
  const el = document.getElementById("factsheet");
  const K = CLASS[s.class];
  const has = v => v !== "" && v !== null && v !== undefined;
  el.hidden = false;
  el.innerHTML = `
    <button class="close" aria-label="Close fact sheet">Close</button>
    <h2>${s.name} <span class="pill"><span class="dot ${s.class}" style="background:${K.color}">${K.icon}</span>${K.label}</span></h2>
    <p class="sub">${s.river} · ${fmt(s.capacity_mw, 0)} MW · type ${s.type}${s.comment ? " · " + s.comment : ""}</p>
    <p><b>Relevance ${RELEVANCE[s.relevance]}.</b> ${s.relevance_reason}</p>
    ${GEOM[s.id] ? `<p><button class="close show-reach" style="float:none">Show the outlet and 1 km downstream on the satellite map</button></p>` : `<p class="sub">No SWORD geometry for this site.</p>`}
    ${s.next_measurement ? `<p class="next"><b>Recommended next measurement:</b> ${s.next_measurement.measurement}<br><span class="sub">${s.next_measurement.why}</span>
      ${s.next_measurement.then ? `<br><b>Then:</b> ${s.next_measurement.then.measurement}` : ""}</p>` : ""}
    ${(s.warnings || []).map(v => `<p class="next" style="border-color:var(--warn)">⚠ ${v}</p>`).join("")}
    ${outStep(s) ? `<p class="next" style="border-color:var(--out)"><b>Removed at step ${outStep(s)}:</b> ${s.reason}</p>` : ""}
    <div class="fs-grid">
      <div>
        <h3>Criteria</h3>
        <dl class="kv">
          <dt>Depth basis</dt><dd>${s.depth_basis}</dd>
          <dt>Mean depth at Q95</dt><dd>${fmt(s.mc.h95_nominal)} m (local requirement ≥ ${fmt(c.min_depth_m, 1)} m)</dd>
          <dt>Local depth, 5–95 %</dt><dd>${fmt(s.mc.h95_p05_p95[0])} – ${fmt(s.mc.h95_p05_p95[1])} m</dd>
          <dt>Mean velocity at Q50</dt><dd>${fmt(s.mc.v50_nominal)} m/s (requirement &gt; ${fmt(c.min_velocity_ms, 1)} m/s)</dd>
          <dt>Local velocity, 5–95 %</dt><dd>${fmt(s.mc.v50_p05_p95[0])} – ${fmt(s.mc.v50_p05_p95[1])} m/s</dd>
          <dt>P(depth)</dt><dd>${fmt(s.mc.P_depth)}</dd>
          <dt>P(velocity)</dt><dd>${fmt(s.mc.P_velocity)}</dd>
          <dt><b>P(suitable)</b></dt><dd><b>${fmt(s.mc.P_suitable)}</b></dd>
        </dl>
        <h3>Input data</h3>
        <dl class="kv">
          <dt>Q50 / Q95</dt><dd>${fmt(s.Q50, 0)} / ${fmt(s.Q95, 0)} m³/s</dd>
          <dt>Width B</dt><dd>${fmt(s.B, 0)} m</dd>
          <dt>Slope S</dt><dd>${fmt(s.S * 1000, 2)} ‰</dd>
          <dt>Flow source</dt><dd>${s.flow_source || "–"}</dd>
          <dt>Flow estimate level</dt><dd>${s.flow_level || "–"}</dd>
          <dt>Slope from</dt><dd>${s.S_source || "–"}</dd>
          <dt>Catchment area</dt><dd>${s.facc_km2 ? fmt(s.facc_km2, 0) + " km² (SWORD)" : "–"}</dd>
          <dt>Water-surface variation</dt><dd>${s.wse_range_swot_m ? fmt(s.wse_range_swot_m, 1) + " m (SWOT p10–p90)" : "–"}</dd>
          <dt>Lake/reservoir downstream</dt><dd>${has(s.lake_within_m) ? fmt(s.lake_within_m, 0) + " m" : "none within 2 km"}</dd>
          <dt>Next dam downstream</dt><dd>${has(s.dam_within_m) ? fmt(s.dam_within_m, 0) + " m" : "none within 15 km"}</dd>
          <dt>Outlet</dt><dd>${fmt(s.lat, 4)}, ${fmt(s.lon, 4)} – ${s.outlet_source || "–"}</dd>
          <dt>Width uncertainty</dt><dd>±${fmt((s.B_rel || DATA.config.uncertainty.B_rel) * 100, 0)} %</dd>
          <dt>JRC id</dt><dd>${s.jrc_id}</dd>
          <dt>JRC coordinate</dt><dd>${s.jrc_lat ? fmt(s.jrc_lat, 3) + ", " + fmt(s.jrc_lon, 3) : "–"}</dd>
        </dl>
      </div>
      <div>
        <h3>Flow duration curve</h3>
        <div class="chart" id="dc"></div>
        <p class="sub" style="font-size:12px">Source: ${s.duration.source || "–"}</p>
      </div>
      <div>
        <h3>What drives the uncertainty?</h3>
        <div class="chart" id="sens"></div>
        <p class="sub" style="font-size:12px">Share of the variance in the outcome for ${s.mc.sensitivity_target || "–"} that disappears if the parameter were known exactly (normalised to 100 %).</p>
      </div>
    </div>`;
  el.querySelector(".close").onclick = () => { el.hidden = true; clearReach(); };
  if (s.duration.Q.length) drawDurationCurve(document.getElementById("dc"), s);
  else document.getElementById("dc").innerHTML = `<p class="empty">No flow data for this site.</p>`;
  drawSensitivity(document.getElementById("sens"), s);
  const btn = el.querySelector(".show-reach");
  const toMap = () => document.querySelector(".map-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
  if (btn) btn.onclick = () => { drawReach(s); toMap(); };
  drawReach(s);
  if (opts.scroll === "map") toMap();
  else if (opts.scroll === "sheet") el.scrollIntoView({ behavior: "smooth", block: "start" });
}

function drawDurationCurve(host, s) {
  const W = 360, H = 220, m = { l: 48, r: 12, t: 12, b: 34 };
  const xs = s.duration.exceedance_pct, ys = s.duration.Q;
  const yMax = Math.max(...ys) * 1.05;
  const X = p => m.l + (p / 100) * (W - m.l - m.r);
  const Y = q => H - m.b - (q / yMax) * (H - m.t - m.b);
  const ticks = niceTicks(yMax, 4);
  const path = xs.map((p, i) => `${i ? "L" : "M"}${X(p).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");
  const acc = resolve("var(--accent)");
  const mark = (p, q, lbl) => `<circle cx="${X(p)}" cy="${Y(q)}" r="4" fill="${acc}" stroke="${resolve("var(--surface)")}" stroke-width="2"/>
    <text x="${X(p) - 6}" y="${Y(q) - 8}" text-anchor="end" style="fill:var(--ink)">${lbl} = ${fmt(q, 0)}</text>`;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Flow duration curve for ${s.name}">
    ${ticks.map(t => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${m.l - 6}" y="${Y(t) + 4}" text-anchor="end">${fmt(t, 0)}</text>`).join("")}
    <line class="axis" x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}"/>
    ${[0, 25, 50, 75, 100].map(p => `<text x="${X(p)}" y="${H - m.b + 16}" text-anchor="middle">${p}</text>`).join("")}
    <text x="${(m.l + W - m.r) / 2}" y="${H - 4}" text-anchor="middle">Share of time the flow is exceeded (%)</text>
    <text x="12" y="${(H - m.b) / 2}" text-anchor="middle" transform="rotate(-90 12 ${(H - m.b) / 2})">Q (m³/s)</text>
    <path d="${path}" fill="none" stroke="${acc}" stroke-width="2"/>
    ${mark(50, s.Q50, "Q50")}${mark(95, s.Q95, "Q95")}
    <line id="dc-cross" class="axis" y1="${m.t}" y2="${H - m.b}" visibility="hidden"/>
    <rect x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" fill="transparent"/>
  </svg><div class="tip" hidden></div>`;
  const svg = host.querySelector("svg"), tip = host.querySelector(".tip"), cross = host.querySelector("#dc-cross");
  svg.addEventListener("mousemove", e => {
    const r = svg.getBoundingClientRect(), sx = (e.clientX - r.left) * W / r.width;
    const p = Math.max(0, Math.min(100, (sx - m.l) / (W - m.l - m.r) * 100));
    let i = 0; xs.forEach((x, j) => { if (Math.abs(x - p) < Math.abs(xs[i] - p)) i = j; });
    cross.setAttribute("x1", X(xs[i])); cross.setAttribute("x2", X(xs[i])); cross.setAttribute("visibility", "visible");
    tip.hidden = false; tip.style.left = (X(xs[i]) * r.width / W) + "px"; tip.style.top = (Y(ys[i]) * r.height / H) + "px";
    tip.textContent = `Exceeded ${xs[i]} % of the time: ${fmt(ys[i], 0)} m³/s`;
  });
  svg.addEventListener("mouseleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); });
}

function drawSensitivity(host, s) {
  const entries = Object.entries(s.mc.sensitivity).sort((a, b) => b[1] - a[1]);
  if (!entries.length) { host.innerHTML = `<p class="empty">Not computed.</p>`; return; }
  if (entries.every(([, v]) => v === 0)) {
    host.innerHTML = `<p class="empty">No uncertainty left: every draw gives the same outcome (P = ${fmt(s.mc.P_suitable)}).</p>`;
    return;
  }
  const W = 360, rowH = 30, m = { l: 150, r: 44 }, H = entries.length * rowH + 8;
  const acc = resolve("var(--accent)");
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Sensitivity per parameter">
    <line class="axis" x1="${m.l}" x2="${m.l}" y1="0" y2="${H}"/>
    ${entries.map(([p, v], i) => {
      const y = 4 + i * rowH, w = Math.max(1, v * (W - m.l - m.r));
      return `<g><title>${PARAM_NAME[p]}: ${fmt(v * 100, 0)} %</title>
        <text x="${m.l - 8}" y="${y + 15}" text-anchor="end" style="fill:var(--ink)">${PARAM_NAME[p].replace(/ \(.*\)/, "")}</text>
        <path d="M${m.l},${y + 4} h${w - 4} a4,4 0 0 1 4,4 v6 a4,4 0 0 1 -4,4 h${-(w - 4)} z" fill="${acc}"/>
        <text x="${m.l + w + 6}" y="${y + 15}">${fmt(v * 100, 0)} %</text></g>`;
    }).join("")}
  </svg>`;
}

function niceTicks(max, n) {
  const step0 = max / n, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map(f => f * mag).find(s => s >= step0);
  const out = []; for (let t = 0; t <= max; t += step) out.push(t); return out;
}

// ------------------------------------------------------------------ outlet reach on the map
// Click on the map while a plant is selected: show a coordinate to add as a manual outlet.
let pickSite = null;
function enablePick() {
  map.on("click", e => {
    if (!pickSite) return;
    const lat = e.latlng.lat.toFixed(5), lon = e.latlng.lng.toFixed(5);
    const row = `${pickSite.jrc_id},${lat},${lon},checked on satellite image`;
    L.popup().setLatLng(e.latlng).setContent(
      `<b>New outlet for ${pickSite.name}?</b><br>Add this row to <code>data/manual_outlets.csv</code> and rerun the pipeline:<br>
       <code style="user-select:all">${row}</code><br><button class="close" style="float:none;margin-top:6px">Copy</button>`).openOn(map);
    setTimeout(() => {
      const b = document.querySelector(".leaflet-popup-content button");
      if (b) b.onclick = () => navigator.clipboard.writeText(row).then(() => { b.textContent = "Copied"; });
    });
  });
}

function clearReach() {
  pickSite = null;
  if (reachLayer) { map.removeLayer(reachLayer); reachLayer = null; }
  if (reachLegend) { map.removeControl(reachLegend); reachLegend = null; }
}

// Buffers the centreline by half the SWORD width at each node -> polygon of the channel.
function reachPolygon(pts) {
  if (pts.length < 2) return null;
  const left = [], right = [];
  pts.forEach((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const kx = 111320 * Math.cos(p[0] * Math.PI / 180), ky = 111320;
    let dx = (b[1] - a[1]) * kx, dy = (b[0] - a[0]) * ky;
    const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
    const h = Math.max(p[2], 10) / 2;              // half width in metres
    left.push([p[0] + (dx * h) / ky, p[1] - (dy * h) / kx]);
    right.push([p[0] - (dx * h) / ky, p[1] + (dy * h) / kx]);
  });
  return left.concat(right.reverse());
}

function drawReach(s) {
  clearReach();
  const g = GEOM[s.id];
  if (!g) return;
  const warn = resolve("var(--warn)");
  const ll = p => [p[0], p[1]];
  const layers = [];
  if (g.next.length) layers.push(L.polyline([ll(g.window[g.window.length - 1]), ...g.next.map(ll)],
    { color: "#ffffff", weight: 2, dashArray: "2 6", opacity: 0.9 }).bindTooltip("Further downstream (3 km)"));
  if (g.fore.length > 1) layers.push(L.polyline(g.fore, { color: "#ffffff", weight: 2, dashArray: "8 6" })
    .bindTooltip("From the SWORD point past the plant's dam to the outlet"));
  const poly = reachPolygon(g.window);
  if (poly) layers.push(L.polygon(poly, { color: warn, weight: 2, fillColor: warn, fillOpacity: 0.3 })
    .bindTooltip(`Assessed reach: 1 km downstream of the outlet, width ${fmt(s.B, 0)} m (SWORD, median)`));
  layers.push(L.polyline(g.window.map(ll), { color: warn, weight: 2 }));
  layers.push(L.circleMarker(g.jrc, { radius: 6, color: "#ffffff", weight: 2, fillOpacity: 0 })
    .bindTooltip("JRC coordinate (station/dam)"));
  layers.push(L.circleMarker(ll(g.window[0]), { radius: 7, color: "#191919", weight: 2, fillColor: warn, fillOpacity: 1 })
    .bindTooltip(`<b>${s.name}</b> – outlet according to SWORD`));
  layers.push(L.circleMarker(ll(g.window[g.window.length - 1]), { radius: 5, color: "#191919", weight: 2, fillColor: "#ffffff", fillOpacity: 1 })
    .bindTooltip("1 km downstream"));
  reachLayer = L.layerGroup(layers).addTo(map);
  pickSite = s;
  reachLegend = L.control({ position: "bottomright" });
  reachLegend.onAdd = () => {
    const d = L.DomUtil.create("div", "legend reach-legend");
    d.innerHTML = `<b>${s.name}</b>
      <div><span class="sw" style="background:${warn}"></span>1 km assessed reach (width from SWORD)</div>
      <div><span class="ln"></span>Past the dam to the outlet</div>
      <div><span class="ln dot"></span>Further downstream</div>
      <div><span class="dot out" style="border-color:#fff"></span>JRC coordinate</div>
      <div class="sub">Outlet: ${s.outlet_source || "–"}.${s.sword_unreliable === "1" ? " SWORD marks this reach as unreliable." : ""}
      Wrong place? Click the real outlet on the image to get a row for data/manual_outlets.csv.</div>`;
    return d;
  };
  reachLegend.addTo(map);
  if (!map.hasLayer(baseLayers["Satellite"])) {
    map.removeLayer(baseLayers["Map"]);
    map.addLayer(baseLayers["Satellite"]);
  }
  map.fitBounds(L.latLngBounds([...g.fore, ...g.window.map(ll), g.jrc]).pad(0.3), { maxZoom: 16 });
}
