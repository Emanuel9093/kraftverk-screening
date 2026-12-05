"use strict";

const CLASS = {
  suitable:     { label: "Suitable",     icon: "✓", color: "var(--good)" },
  uncertain:    { label: "Uncertain",    icon: "?", color: "var(--warn)" },
  unsuitable:   { label: "Unsuitable",   icon: "✕", color: "var(--crit)" },
  not_assessed: { label: "Not assessed", icon: "–", color: "var(--out)" },
};
// Uncertain plants are split in step 5: how likely the best open-data estimate says "suitable".
const TIER = {
  promising:  { label: "Promising",       color: "var(--accent)" },
  open:       { label: "Open",            color: "var(--warn)" },
  needs_data: { label: "Needs head data", color: "var(--warn)" },
  draw_outlet: { label: "Narrow river, draw the outlet", color: "var(--warn)" },
};
const classLabel = (s) => s.class === "uncertain" && s.tier ? `Uncertain – ${TIER[s.tier].label.toLowerCase()}` : CLASS[s.class].label;
const classColor = (s) => s.class === "uncertain" && s.tier ? TIER[s.tier].color : CLASS[s.class].color;
const PARAM_NAME = { head: "Head and design flow",  B: "Width (B)", S: "Slope (S)", Q: "Flow (Q)", n: "Roughness (n)",
  kh: "Local depth (deep channel)", kv: "Local velocity" };
const RELEVANCE = { A: "A – investigate first", B: "B – next", C: "C – impounded downstream", D: "D – outside the selection" };
// Expected value of the next measurement: does going there actually decide anything?
const VALUE = {
  high: { label: "Decides the site", cls: "val-high" },
  medium: { label: "Worth a look first", cls: "val-med" },
  low: { label: "Low value", cls: "val-low" },
  blocked: { label: "Fix the input first", cls: "val-blocked" },
};
const valuePill = s => {
  const v = s.next_measurement && VALUE[s.next_measurement.expected_value];
  return v ? `<span class="pill ${v.cls}">${v.label}</span>` : "";
};
const fmt = (x, d = 2) => (x === null || x === undefined || x === "" || isNaN(Number(x))) ? "–"
  : Number(x).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d });
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const resolve = (c) => c.startsWith("var(") ? css(c.slice(4, -1)) : c;
const ALL_DESC = "Every plant in the selection before anything has been removed.";

let DATA, GEOM = {}, DEM = {}, SGU = {}, SAVED = {}, AUTO = {}, map, markers = {}, currentStep = 6;
let baseLayers, reachLayer = null, reachLegend = null;
let selected = null;            // id of the plant shown in the panel
let listTab = "uncertain";      // which tab the List view is on
// Flow of the wireframe: Sweden -> river -> plant. The campaign river is a team decision taken
// from the design brief, not something the model computes.
const CAMPAIGN_RIVER = "Luleälven";
let river = CAMPAIGN_RIVER, view = "river", riverLayer = null;
const SHORT = ["All", "Selection", "Reservoir downstream", "Depth", "Velocity", "Classification", "What to measure"];
const riverSites = r => DATA.sites.filter(s => s.river === r);
const uncertainOn = r => riverSites(r).filter(isUncertain);
const $ = id => document.getElementById(id);
// The map is not readable by a screen reader, so every change of state is spoken here.
const announce = msg => { const l = $("live"); if (l) l.textContent = msg; };

// Step at which a site drops out (class unsuitable in step 5 counts as removed there).
// Removed at step 2: the lake or dam downstream backs the water up over the zone. Manning's depth and velocity
// assume water flowing down a slope, so they do not describe these reaches (deep, slow water) and are not shown.
const impounded = (s) => s.removed_at_step === 2;
const IMP_SHORT = "not applicable: impounded (step 2)";
const impText = (s) => `<b>Not applicable – the water here is backed up.</b> ${esc(s.reason)}. The water is then deep and slow,
  set by the level of the lake or dam downstream. Manning's equation assumes water flowing down a slope and would give a thin,
  fast layer (${fmt(s.mc.h95_nominal)} m, ${fmt(s.mc.v50_nominal)} m/s) – not a real depth, so it is not used.`;
const outStep = (s) => s.removed_at_step ?? (s.class === "unsuitable" ? 5 : null);
const passedStep = (s, k) => !(k >= 1 && isGone(s)) && (outStep(s) === null || outStep(s) > k);
const isOut = (s, k) => showDiscarded ? !isGone(s) : criteria.size ? !matches(s) : !passedStep(s, k);

// ---- discarded by hand ------------------------------------------------------
// The screening can be wrong (a reach copied from the wrong water, say), so a person can overrule it.
// A discarded plant leaves every step after "All candidates". Kept in this browser; the data is untouched.
const DISCARD_KEY = "alv-discarded";
const discarded = (() => { try { return JSON.parse(localStorage.getItem(DISCARD_KEY)) || {}; } catch { return {}; } })();
const isGone = s => !!discarded[s.id];
const isUncertain = s => s.class === "uncertain" && !isGone(s);
let showDiscarded = false;
const goneSites = () => DATA.sites.filter(isGone);

// ---- depth and velocity can be filtered together ----------------------------
// Only plants that reach the two criteria (past selection and reservoir) are compared. "Passes" is the
// screening rule: probability of at least 0.2. Depth uses the more favourable of the two estimates,
// as the depth step does; without a head there is no tailrace estimate and depth stays unknown (kept).
const PASS_P = 0.2;
const criteria = new Set();
function depthP(s) {
  if (s.depth_data) return s.mc.P_depth;
  return s.tailrace ? Math.max(s.mc.P_depth || 0, s.tailrace.P_depth) : null;
}
const CRITERIA = {
  depth: { label: "Depth", chip: "Depth \u2265 5 m", p: depthP, pass: s => depthP(s) === null || depthP(s) >= PASS_P },
  velocity: { label: "Velocity", chip: "Velocity > 1.3 m/s", p: s => s.mc.P_velocity, pass: s => s.mc.P_velocity >= PASS_P },
};
const compared = s => passedStep(s, 2);
const matches = s => compared(s) && [...criteria].every(k => CRITERIA[k].pass(s));
// how good a plant is on the chosen criteria; null when one of them is unknown
function score(s) {
  const ps = [...criteria].map(k => CRITERIA[k].p(s));
  return ps.some(p => p === null || p === undefined) ? null : ps.reduce((x, y) => x * y, 1);
}
const ranked = () => DATA.sites.filter(matches)
  .sort((a, b) => (score(b) ?? -1) - (score(a) ?? -1) || (b.capacity_mw || 0) - (a.capacity_mw || 0));
const criteriaName = () => [...criteria].map(k => CRITERIA[k].label).join(" + ");

Promise.all([
  fetch("data/results.json", { cache: "no-cache" }).then(r => r.json()),
  fetch("data/geometry.json", { cache: "no-cache" }).then(r => r.ok ? r.json() : {}).catch(() => ({})),
  fetch("data/edits.json", { cache: "no-store" }).then(r => r.ok ? r.json() : {}).catch(() => ({})),
  fetch("data/auto_channels.json", { cache: "no-cache" }).then(r => r.ok ? r.json() : {}).catch(() => ({})),
  fetch("data/sgu_summary.json", { cache: "no-cache" }).then(r => r.ok ? r.json() : {}).catch(() => ({})),
  fetch("data/dem_profiles.json", { cache: "no-cache" }).then(r => r.ok ? r.json() : {}).catch(() => ({})),
]).then(([data, geom, edits, auto, sgu, dem]) => { SGU = sgu || {}; DEM = dem || {}; GEOM = geom; SAVED = edits || {}; AUTO = auto || {}; init(data); });
// what the screening uses for a plant: edits saved on the website, else the automatic OSM channels
const baseRecord = id => SAVED[id] || AUTO[id];

function init(data) {
  DATA = data;
  data.sites.forEach(s => { s.mc = s.mc || { sensitivity: {}, h95_p05_p95: [null, null], v50_p05_p95: [null, null] }; });
  $("generated").textContent = data.generated;
  const u = data.config.uncertainty;
  $("mc-desc").textContent =
    `${data.config.n_draws.toLocaleString("en-GB")} draws per site: n ∈ [${fmt(u.n[0], 3)}, ${fmt(u.n[1], 3)}], ` +
    `B ±${u.B_rel * 100} %, Q ±${u.Q_rel * 100} %, S ±${u.S_rel * 100} % (uniform distributions).`;
  const PARAM = { head: "Head and design flow", B: "Width (B)", S: "Slope (S)", Q: "Flow (Q)", n: "Roughness (n)",
                  kh: "Local depth factor", kv: "Local velocity factor" };
  $("measure-table").innerHTML = Object.entries(data.next_measurement_map || {})
    .map(([k, v]) => `<tr><td><b>${esc(PARAM[k] || k)}</b></td><td>${esc(v)}</td></tr>`).join("");
  $("src-line").textContent =
    `${data.sites.length} JRC plants, SMHI ${data.config.flow_period || ""}, SWORD v17c`;
  $("demo-banner").textContent =
    `Flow: measured daily discharge from SMHI ${data.config.flow_period || ""}, scaled to the plant. ` +
    `Width, slope and impoundment: SWORD v17c. Depth and velocity inside a local 10 × 20 m zone are not in ` +
    `open data, so no site can be better than uncertain until someone measures it.`;
  buildAnswer();
  buildStepsTable();
  buildSteps();
  buildMap();
  buildListTabs();
  wireListFilters();
  buildTable();
  wireChrome();
  const incoming = location.search;
  setStep(6, { quiet: true });
  fitRiver(CAMPAIGN_RIVER);
  restoreFromUrl(incoming);
}

// Answer first (DESIGN.md §2): the conclusion, then the method one click away.
function buildAnswer() {
  const n = DATA.sites.length;
  const fit = DATA.sites.filter(s => s.class === "suitable").length;
  const here = uncertainOn(CAMPAIGN_RIVER).length;
  $("answer-head").textContent = here ? `Recommended starting point: ${CAMPAIGN_RIVER}, ${here} uncertain plant${here > 1 ? "s" : ""} on one river`
    : `Recommended starting point: none, no uncertain plants left on the ${CAMPAIGN_RIVER}`;
}


function buildStepsTable() {
  const rows = [{ nr: 0, name: "All candidates", description: ALL_DESC }, ...DATA.steps];
  $("steps-table").innerHTML =
    `<thead><tr><th>Step</th><th class="num">Left</th><th>What it does</th></tr></thead><tbody>` +
    rows.map(r => `<tr><td><b>${esc(r.name)}</b></td>
      <td class="num">${remainingAfter(r.nr)}</td><td>${esc(r.description)}</td></tr>`).join("") +
    `</tbody>`;
}

// ------------------------------------------------------------------ steps
function buildSteps() {
  const nav = document.getElementById("steps");
  const all = [{ nr: 0, name: "All candidates", description: ALL_DESC }, ...DATA.steps];
  const key = { 3: "depth", 4: "velocity" };
  // The count is the point of each step, so it belongs on the chip, not only in the funnel.
  nav.innerHTML = all.map(s => {
    const k = key[s.nr];
    if (k) {
      const n = DATA.sites.filter(x => compared(x) && CRITERIA[k].pass(x)).length;
      return `<button type="button" data-step="${s.nr}" data-criterion="${k}" class="criterion" aria-pressed="false"
        aria-label="${CRITERIA[k].chip}: ${n} plants. Can be combined with the other criterion.">
        <span class="tick" aria-hidden="true">+</span> ${CRITERIA[k].chip} (${n})</button>`;
    }
    const n = remainingAfter(s.nr);
    return `<button type="button" data-step="${s.nr}" aria-pressed="false"
      aria-label="${esc(s.name)}: ${n} plants left">${SHORT[s.nr] || esc(s.name)} (${n})</button>`;
  }).join("") + `<button type="button" id="chip-discarded" class="discarded-chip" aria-pressed="false">View discarded (${goneSites().length})</button>`;
  nav.onclick = e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.id === "chip-discarded") return toggleDiscarded();
    if (b.dataset.criterion) toggleCriterion(b.dataset.criterion); else setStep(+b.dataset.step);
  };
}

function paintChips() {
  document.querySelectorAll("#steps button").forEach(b => {
    const k = b.dataset.criterion;
    const on = b.id === "chip-discarded" ? showDiscarded
      : !showDiscarded && (k ? criteria.has(k) : !criteria.size && +b.dataset.step === currentStep);
    b.setAttribute("aria-pressed", String(on));
    if (k) b.querySelector(".tick").textContent = on ? "\u2713" : "+";
  });
}

function toggleDiscarded() {
  if (showDiscarded) { setStep(6); fitRiver(CAMPAIGN_RIVER); return; }
  showDiscarded = true;
  criteria.clear();
  if (selected) clearSummary();
  if (!document.body.classList.contains("view-list")) view = "sweden";
  showDiscardedState();
  const gone = goneSites();
  if (gone.length) map.fitBounds(L.latLngBounds(gone.map(s => [s.lat, s.lon])).pad(0.2), { maxZoom: 8 });
}

function showDiscardedState() {
  const n = goneSites().length;
  paintChips();
  $("step-desc").textContent = "Plants a person ruled out by hand. They are left out of every step until restored. Saved in this browser only.";
  $("showing").textContent = `Showing: Discarded (${n})`;
  updateMarkers(); buildLegend(); buildBest(); buildRiverLayer(); buildTable();
  $("panel").scrollTop = 0;
  announce(`${n} discarded plants.`);
}

function buildDiscardedCard(host) {
  const gone = goneSites();
  host.innerHTML = `<h2>Discarded plants</h2>
    <p class="sub">${gone.length ? "Ruled out by hand. Restore one to bring it back into the screening."
      : "Nothing discarded yet. Open a plant and choose Discard plant."}</p>
    <ul class="plain-list">${gone.map(s => `<li class="gone-row">
      <button type="button" class="best-row" data-id="${s.id}"><span></span>
        <span><b>${esc(s.name)}</b><span class="meta">${esc(s.river)}. ${esc(discarded[s.id].reason || "No reason written")} (${esc(discarded[s.id].date)})</span></span><span></span></button>
      <button type="button" class="btn" data-restore="${s.id}" aria-label="Restore ${esc(s.name)}">Restore</button></li>`).join("")}</ul>`;
  host.querySelectorAll("[data-id]").forEach(b => b.onclick = () => showSummary(b.dataset.id));
  host.querySelectorAll("[data-restore]").forEach(b => b.onclick = () => setDiscarded(b.dataset.restore, null));
}

// reason = null restores the plant
function setDiscarded(id, reason) {
  if (reason === null) delete discarded[id];
  else discarded[id] = { reason, date: new Date().toISOString().slice(0, 10) };
  try { localStorage.setItem(DISCARD_KEY, JSON.stringify(discarded)); } catch { /* private mode: lasts until reload */ }
  const name = DATA.sites.find(s => s.id === id).name;
  const open = selected === id, wasShowing = showDiscarded, chosen = [...criteria];
  buildAnswer(); buildStepsTable(); buildSteps(); buildListTabs();
  if (wasShowing) showDiscardedState();
  else if (chosen.length) { criteria.delete(chosen[0]); toggleCriterion(chosen[0]); }
  else setStep(currentStep, { quiet: true });
  if (open) showSummary(id); else buildPlanLists();
  buildCrumb();
  announce(`${name} ${reason === null ? "restored" : "discarded"}.`);
}

// the discard control under a plant's summary
function wireDiscard(s) {
  const box = $("discard-box");
  if (isGone(s)) {
    const x = discarded[s.id];
    box.innerHTML = `<div class="note-box gone-note"><span><b>Discarded by hand on ${esc(x.date)}.</b> ${esc(x.reason || "No reason written.")}</span>
      <span><button type="button" class="btn" id="sum-restore">Restore plant</button></span></div>`;
    $("sum-restore").onclick = () => setDiscarded(s.id, null);
    $("sum-discard").hidden = true;
    return;
  }
  $("sum-discard").onclick = () => {
    $("sum-discard").hidden = true;
    box.innerHTML = `<div class="pcard discard-form">
      <label for="discard-reason">Why discard ${esc(s.name)}? (optional)</label>
      <input type="text" id="discard-reason" maxlength="160" placeholder="Wrong river, outlet in a tunnel...">
      <p><button type="button" class="btn btn-danger" id="discard-ok">Discard</button>
        <button type="button" class="btn" id="discard-cancel">Cancel</button></p></div>`;
    const ok = () => setDiscarded(s.id, $("discard-reason").value.trim());
    $("discard-ok").onclick = ok;
    $("discard-reason").onkeydown = e => { if (e.key === "Enter") ok(); };
    $("discard-cancel").onclick = () => { box.innerHTML = ""; $("sum-discard").hidden = false; $("sum-discard").focus(); };
    $("discard-reason").focus();
    box.scrollIntoView({ block: "nearest" });
  };
}

function toggleCriterion(k) {
  showDiscarded = false;
  criteria.has(k) ? criteria.delete(k) : criteria.add(k);
  if (!criteria.size) { setStep(6); fitRiver(CAMPAIGN_RIVER); return; }
  if (selected) clearSummary();
  if (view !== "sweden" && !document.body.classList.contains("view-list")) view = "sweden";
  paintChips();
  const n = DATA.sites.filter(matches).length;
  $("step-desc").textContent = `Comparing the ${DATA.sites.filter(compared).length} plants that pass selection and reservoir. ` +
    `A plant matches when each chosen criterion has a probability of at least ${PASS_P}. Choose both to combine them.`;
  $("showing").textContent = `Showing: ${criteriaName()} (${n})`;
  updateMarkers(); buildLegend(); buildBest(); buildRiverLayer(); buildTable();
  $("panel").scrollTop = 0;
  map.fitBounds(L.latLngBounds(DATA.sites.filter(matches).map(s => [s.lat, s.lon])).pad(0.1), { maxZoom: 7 });
  announce(`${criteriaName()}: ${n} plants match.`);
}

// the best plants on the chosen criteria, first in the side panel
function buildBest() {
  const host = $("best");
  host.hidden = !criteria.size && !showDiscarded;
  if (showDiscarded) return buildDiscardedCard(host);
  if (!criteria.size) { host.innerHTML = ""; return; }
  const list = ranked();
  const pct = (k, s) => { const p = CRITERIA[k].p(s); return `${CRITERIA[k].label} ${p === null ? "unknown (no head)" : fmt(p)}`; };
  host.innerHTML = `<h2>Best by ${criteriaName().toLowerCase()}</h2>
    <p class="sub">${list.length} plants match. Ranked by ${criteria.size > 1 ? "P(depth) \u00d7 P(velocity)" : "P(" + criteriaName().toLowerCase() + ")"}.
      A high value is a reason to measure, not a confirmation.</p>
    <ol class="plain-list">${list.slice(0, 5).map((s, i) => `<li><button type="button" class="best-row" data-id="${s.id}">
      <span class="rank">${i + 1}</span>
      <span><b>${esc(s.name)}</b><span class="meta">${esc(s.river)}. ${[...criteria].map(k => pct(k, s)).join(", ")}</span>
        ${(s.warnings || []).length ? `<span class="meta warn-text">Check before trusting: see warnings in the plant</span>` : ""}</span>
      <span class="val">${score(s) === null ? "\u2013" : fmt(score(s))}</span></button></li>`).join("")}</ol>
    <p><button type="button" class="btn" id="best-all">See all ${list.length} in the list</button></p>`;
  host.querySelectorAll("[data-id]").forEach(b => b.onclick = () => showSummary(b.dataset.id));
  $("best-all").onclick = () => setView("list");
}

function setStep(k, opts = {}) {
  currentStep = k;
  criteria.clear();
  showDiscarded = false;
  paintChips();
  buildBest();
  const s = DATA.steps.find(x => x.nr === k);
  const desc = s ? s.description : ALL_DESC;
  $("step-desc").textContent = desc;
  $("showing").textContent = `Showing: ${SHORT[k]} (${remainingAfter(k)})`;
  updateMarkers();
  buildFunnel();
  buildLegend();
  buildPlanLists();
  buildRiverLayer();
  buildTable();
  syncUrl();
  if (!opts.quiet) announce(`Step ${k}: ${remainingAfter(k)} plants left. ${desc}`);
}

function remainingAfter(k) {
  if (k === 6) return DATA.sites.filter(isUncertain).length;
  return DATA.sites.filter(s => passedStep(s, k)).length;
}

function buildFunnel() {
  const names = ["All candidates", "Selection and data", "Reservoir downstream", "Depth",
                 "Velocity", "Classification", "Uncertain, to measure"];
  const max = DATA.sites.length;
  $("funnel").innerHTML = names.map((name, nr) => {
    const n = remainingAfter(nr), on = nr === currentStep;
    const none = nr === 3 && n === remainingAfter(2) ? ` <span class="quiet">(rules out none)</span>` : "";
    return `<button type="button" class="funnel-row ${on ? "active" : ""} ${nr === 6 ? "last" : ""}" data-step="${nr}"
        aria-pressed="${on}" aria-label="${name}: ${n} plants left. Show this step on the map.">
      <span class="label">${name}${none}</span>
      <span class="track"><span class="bar" style="width:${(n / max) * 100}%"></span></span>
      <span class="n">${n}</span></button>`;
  }).join("");
  document.querySelectorAll(".funnel-row").forEach(el => el.onclick = () => setStep(+el.dataset.step));
}

// ------------------------------------------------------------------ map
function siteStyle(s, k) {
  if (showDiscarded && isGone(s)) return { color: "#A40E26", fillColor: "#CF222E", fillOpacity: 1, radius: 9, weight: 2 };
  if (isOut(s, k)) return { color: resolve("var(--out)"), fillColor: resolve("var(--out)"), fillOpacity: 0.15, radius: 6, weight: 2 };
  const c = !criteria.size && k >= 5 ? resolve(classColor(s)) : resolve("var(--accent)");
  return { color: resolve("var(--surface)"), fillColor: c, fillOpacity: 1, radius: 9, weight: 2 };
}

// ---- historical imagery: Esri World Imagery Wayback (one release per year) and Sentinel-2 cloudless (EOX)
// The same place photographed in different years shows the river at different water levels: an image taken at
// low flow or with the spillway closed shows the bed, banks and the real outlet channel.
const ESRI_LIVE = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const WAYBACK_CONFIG = "https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/waybackconfig.json";
const S2_YEARS = [2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017, 2016];
let WAYBACK = [];          // [{key, year, release, title, meta}] newest first, one per year
let waybackLoading = null;
const IMG_DATE_CACHE = {}; // "key|lat|lon" -> {date, sensor, res} or null
let imageryKey = "live";

function imageryLayer(key) {
  if (key === "live") return L.tileLayer(ESRI_LIVE, {
    maxZoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics and the GIS User Community" });
  if (key.startsWith("s2-")) {
    const y = +key.slice(3), name = y === 2016 ? "s2cloudless_3857" : `s2cloudless-${y}_3857`;
    return L.tileLayer(`https://tiles.maps.eox.at/wmts/1.0.0/${name}/default/g/{z}/{y}/{x}.jpg`, {
      maxZoom: 19, maxNativeZoom: 15,
      attribution: `Sentinel-2 cloudless ${y} by <a href="https://s2maps.eu">EOX IT Services GmbH</a> (modified Copernicus Sentinel data), CC BY-NC-SA 4.0` });
  }
  const w = WAYBACK.find(r => r.key === key);
  return L.tileLayer(`https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/${w.release}/{z}/{y}/{x}`, {
    maxZoom: 19, attribution: `Esri World Imagery Wayback ${w.title} © Esri, Maxar, Earthstar Geographics` });
}

function loadWayback() {
  if (!waybackLoading) waybackLoading = fetch(WAYBACK_CONFIG).then(r => r.json()).then(cfg => {
    const rel = Object.entries(cfg).map(([release, r]) => {
      const m = /(\d{4})-(\d{2})-(\d{2})/.exec(r.itemTitle || "");
      return m && { release, title: m[0], year: +m[1], meta: r.metadataLayerUrl };
    }).filter(Boolean).sort((a, b) => b.title.localeCompare(a.title));
    const byYear = {};
    rel.forEach(r => { if (!byYear[r.year]) byYear[r.year] = r; });   // newest release of each year
    WAYBACK = Object.values(byYear).sort((a, b) => b.year - a.year).map(r => ({ ...r, key: `wb-${r.release}` }));
    return WAYBACK;
  }).catch(e => { waybackLoading = null; throw e; });
  return waybackLoading;
}

// capture date of the photo at a point, from the release's metadata service (finest layer that has one)
async function captureDate(key, lat, lon, zoom) {
  const w = key === "live" ? WAYBACK[0] : WAYBACK.find(r => r.key === key);
  if (!w) return null;
  const z = Math.round(zoom);
  const ck = `${key}|${lat.toFixed(3)}|${lon.toFixed(3)}|${z}`;
  if (ck in IMG_DATE_CACHE) return IMG_DATE_CACHE[ck];
  const d = 0.01, q = new URLSearchParams({
    geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint", sr: "4326", layers: "all", tolerance: "0",
    mapExtent: `${lon - d},${lat - d},${lon + d},${lat + d}`, imageDisplay: "400,400,96", returnGeometry: "false", f: "json" });
  let out = null;
  try {
    const r = await (await fetch(`${w.meta}/identify?${q}`, { signal: AbortSignal.timeout(40000) })).json();
    const hits = (r.results || []).filter(x => x.attributes && /^\d{8}$/.test(x.attributes.SRC_DATE || ""))
      .sort((a, b) => a.layerId - b.layerId);
    // the photo drawn at this zoom (each source covers MinMapLevel..MaxMapLevel), else the finest one
    const hit = hits.find(x => +x.attributes.MinMapLevel <= z && z <= +x.attributes.MaxMapLevel) || hits[0];
    if (hit) {
      const a = hit.attributes, t = a.SRC_DATE;
      out = { date: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`, sensor: a.SRC_DESC || "", res: a.SRC_RES || "" };
    }
  } catch (e) { return undefined; }   // failed (some archive years answer slowly): not cached, asked again later
  IMG_DATE_CACHE[ck] = out;
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const niceDate = d => `${+d.slice(8, 10)} ${MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`;

function imageryControl(group) {
  const ctl = L.control({ position: "bottomright" });
  let sel, info, layer = group.getLayers()[0], labelledAt = "";
  const setInfo = async () => {
    if (imageryKey.startsWith("s2-")) {
      info.textContent = `Cloud-free mosaic of Sentinel-2 images from summer ${imageryKey.slice(3)}, 10 m pixels: shows where the water is, not details.`;
      return;
    }
    const c = map.getCenter(), k = imageryKey;
    info.textContent = "Photo date: looking up…";
    try { await loadWayback(); } catch (e) { info.textContent = "Photo date: unknown (archive not reachable)."; return; }
    const d = await captureDate(k, c.lat, c.lng, map.getZoom());
    if (k !== imageryKey) return;
    info.textContent = d ? `Photo at the map centre taken ${niceDate(d.date)}${d.sensor ? ` (${d.sensor}${d.res ? `, ${d.res} m` : ""})` : ""}.`
      : d === undefined ? "Photo date: the archive did not answer (try again by moving the map)." : "Photo date: not given for this spot.";
  };
  // write the photo date at the map centre into each year's option and mark years that reuse an older photo
  const labelOptions = async () => {
    try { await loadWayback(); } catch (e) { return; }
    const c = map.getCenter(), at = `${c.lat.toFixed(3)},${c.lng.toFixed(3)},${map.getZoom()}`;
    if (at === labelledAt) return;
    labelledAt = at;
    const z = map.getZoom(), dates = WAYBACK.map(() => undefined);   // undefined: still asking, null: no date
    // one option per different photo (the newest release that has it), rebuilt as each answer arrives so one
    // slow release does not hold up the rest; the selected release always stays in the list
    const write = () => {
      const grp = sel.querySelector("optgroup.wayback");
      if (!grp) return;
      const seen = new Set(), opts = [];
      WAYBACK.forEach((w, i) => {
        const d = dates[i];
        if (d && seen.has(d.date) && w.key !== imageryKey) return;
        if (d) seen.add(d.date);
        opts.push([w.key, d ? `Photo ${niceDate(d.date)}${d.sensor ? ` (${d.sensor})` : ""}`
                             : `${w.year} archive${d === null ? " – date unknown" : ""}`, d ? d.date : `${w.year}`]);
      });
      opts.sort((a, b) => b[2].localeCompare(a[2]));
      grp.innerHTML = opts.map(([k, t]) => `<option value="${k}">${t}</option>`).join("");
      sel.value = imageryKey;
    };
    WAYBACK.forEach((w, i) => captureDate(w.key, c.lat, c.lng, z).then(d => {
      if (labelledAt !== at) return;
      if (d === undefined) { labelledAt = ""; dates[i] = null; } else dates[i] = d;   // failed: retry on the next look
      write();
    }));
  };
  ctl.onAdd = () => {
    const div = L.DomUtil.create("div", "leaflet-bar imagery-ctl");
    div.innerHTML = `<label>Satellite image <select id="imagery-sel"><option value="live">Latest (Esri)</option></select></label>
      <div class="sub" id="imagery-info"></div>`;
    L.DomEvent.disableClickPropagation(div);
    L.DomEvent.disableScrollPropagation(div);
    sel = div.querySelector("select");
    info = div.querySelector("#imagery-info");
    const s2 = `<optgroup label="Sentinel-2 (coarse, every summer)">` +
      S2_YEARS.map(y => `<option value="s2-${y}">${y} Sentinel-2 summer (10 m)</option>`).join("") + `</optgroup>`;
    loadWayback().then(ws => {
      sel.innerHTML = `<option value="live">Latest (Esri)</option>
        <optgroup class="wayback" label="Esri archive (sharp; each different photo once)">${ws.map(w => `<option value="${w.key}">${w.year} archive</option>`).join("")}</optgroup>${s2}`;
      sel.value = imageryKey;
    }).catch(() => sel.insertAdjacentHTML("beforeend", s2));
    sel.addEventListener("focus", labelOptions);
    sel.addEventListener("mousedown", labelOptions);
    sel.addEventListener("change", () => {
      imageryKey = sel.value;
      group.removeLayer(layer);
      layer = imageryLayer(imageryKey);
      group.addLayer(layer);
      setInfo();
    });
    const show = () => { div.hidden = !map.hasLayer(group); if (!div.hidden) { setInfo(); labelOptions(); } };
    map.on("baselayerchange", show);
    map.on("layeradd", e => { if (e.layer === group) show(); });
    map.on("moveend", () => { if (!div.hidden) { setInfo(); labelOptions(); } });
    setTimeout(show, 0);
    return div;
  };
  return ctl;
}

function buildMap() {
  map = L.map("map", { scrollWheelZoom: true, zoomControl: false });
  // Top corners belong to the breadcrumb and the view switch; Leaflet stacks controls sharing a corner.
  L.control.zoom({ position: "bottomright" }).addTo(map);
  const streets = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap contributors",
  });
  // "Satellite" is a group holding one image layer at a time: the live Esri image or an older one (imagery control)
  const satellite = L.layerGroup([imageryLayer("live")]);
  const labels = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Labels © Esri",
  });
  baseLayers = { "Map": streets, "Satellite": satellite };
  streets.addTo(map);
  // The Map / Satellite switch in .map-top replaces Leaflet's own control: one visible way of
  // changing the base layer, reachable with the keyboard, instead of two that disagree.
  L.control.layers({}, { "Place names": labels }, { position: "bottomright", collapsed: true }).addTo(map);
  imageryControl(satellite).addTo(map);
  DATA.sites.forEach(s => {
    const m = L.circleMarker([s.lat, s.lon], siteStyle(s, currentStep)).addTo(map);
    m.on("click", () => showSummary(s.id));
    markers[s.id] = m;
  });
  map.fitBounds(L.latLngBounds(DATA.sites.map(s => [s.lat, s.lon])).pad(0.15));
  // zooming by hand switches between the numbered overview and the river view too
  map.on("zoomend", () => {
    if (selected) return;
    const pts = riverSites(river).map(s => [s.lat, s.lon]);
    const riverZoom = Math.min(10, map.getBoundsZoom(L.latLngBounds(pts).pad(0.2)));
    const want = map.getZoom() < riverZoom ? "sweden" : "river";
    if (want === "river" && view === "river") return;
    view = want;
    buildRiverLayer(); buildCrumb();
  });
  viewButtons().addTo(map);
}

// Map buttons under the zoom: centre on the outlet of the open plant, and back to all of Sweden.
function viewButtons() {
  const ctl = L.control({ position: "bottomright" });
  ctl.onAdd = () => {
    const div = L.DomUtil.create("div", "leaflet-bar view-buttons");
    div.innerHTML = `<a href="#" role="button" data-v="outlet" title="Centre on the outlet of the open plant">⌖</a>
      <a href="#" role="button" data-v="sweden" title="Back to all of Sweden">SE</a>`;
    L.DomEvent.disableClickPropagation(div);
    div.querySelectorAll("a").forEach(a => a.addEventListener("click", e => {
      e.preventDefault();
      if (a.dataset.v === "sweden") {
        map.fitBounds(L.latLngBounds(DATA.sites.map(s => [s.lat, s.lon])).pad(0.15));
        return;
      }
      const id = edit ? edit.site.id : focusId, s = id && DATA.sites.find(x => x.id === id);
      if (!s) { a.title = "Open a plant first"; return; }
      // the release point of the reach being edited, else the outlet of the plant
      const ll = edit && edit.D ? (() => { const [x, y] = lineAt(edit.start); return xyToLL(x + edit.off[0], y + edit.off[1]); })() : [s.lat, s.lon];
      map.setView(ll, Math.max(map.getZoom(), 16));
    }));
    return div;
  };
  return ctl;
}

function updateMarkers() {
  DATA.sites.forEach(s => {
    const m = markers[s.id];
    m.setStyle(siteStyle(s, currentStep));
    const out = isOut(s, currentStep);
    const status = isGone(s) && currentStep >= 1 ? `Discarded by hand${discarded[s.id].reason ? ": " + discarded[s.id].reason : ""}`
      : showDiscarded ? "Not discarded"
      : criteria.size ? (out ? "Does not match the filter" : `Matches ${criteriaName().toLowerCase()}`)
      : out ? `Removed at ${SHORT[outStep(s)]}: ${s.reason}`
      : currentStep >= 5 ? `${classLabel(s)} – ${s.reason}` : "Remaining";
    m.bindTooltip(`<b>${esc(s.name)}</b> (${esc(s.river)})<br>${esc(status)}`);
    // Leaflet draws circle markers as bare SVG paths, which no keyboard can reach, and the path only
    // exists once the layer has been rendered - so the promotion to a button happens here, not in
    // buildMap. Plants already ruled out keep their label but leave the tab order: 147 stops would
    // bury the ones still in play. The List view remains the readable equivalent of the whole map.
    const el = m.getElement();
    if (el) {
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", `${s.name}, ${s.river}. ${status}. See the summary.`);
      el.setAttribute("tabindex", out ? "-1" : "0");
      if (!el.dataset.keyed) {
        el.dataset.keyed = "1";
        el.addEventListener("keydown", e => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showSummary(s.id); }
        });
      }
    }
    if (!out) m.bringToFront();
  });
}

function buildLegend() {
  // Every marker carries a letter as well as a colour: class must never depend on colour alone.
  const items = criteria.size
    ? [`<div><span class="dot" style="background:var(--brand-500)" aria-hidden="true"></span>Matches the filter</div>`]
    : currentStep >= 5
    ? ["suitable", "uncertain", "unsuitable"].map(k =>
        `<div><span class="dot ${k}" style="background:${CLASS[k].color}" aria-hidden="true">${CLASS[k].icon}</span>${CLASS[k].label}</div>`)
    : [`<div><span class="dot" style="background:var(--brand-500)" aria-hidden="true"></span>Still in</div>`];
  if (!criteria.size && currentStep >= 5)
    items.splice(1, 0, `<div><span class="dot" style="background:${TIER.promising.color}" aria-hidden="true">?</span>Uncertain, promising</div>`);
  items.push(`<div><span class="dot out" aria-hidden="true">–</span>Ruled out</div>`);
  if (criteria.size) items[items.length - 1] = `<div><span class="dot out" aria-hidden="true">\u2013</span>Does not match</div>`;
  if (showDiscarded) items.splice(0, items.length, `<div><span class="dot" style="background:#CF222E" aria-hidden="true"></span>Discarded by hand</div>`,
    `<div><span class="dot out" aria-hidden="true">\u2013</span>Not discarded</div>`);
  $("legend").innerHTML = `<div class="legend-title">How to read the map</div>` + items.join("");
}

// ------------------------------------------------------------------ ranking & table

const classBadge = s => `<span class="badge ${s.class}"><span aria-hidden="true">${CLASS[s.class].icon}</span>${classLabel(s)} (P ${fmt(s.mc.P_suitable)})</span>`;

// Uncertain sites whose tailrace, built for the turbine flow, is probably deep enough: where to measure first.
function buildPlanLists() {
  $("field-river").textContent = CAMPAIGN_RIVER;
  const list = uncertainOn(CAMPAIGN_RIVER).filter(s => s.next_measurement)
    .sort((a, b) => (b.promise || 0) - (a.promise || 0));
  $("field").innerHTML = list.map(s => `<li><button type="button" class="field-row" data-id="${s.id}" aria-current="${s.id === selected}">
      <span><b>${esc(s.name)}, ${fmt(s.capacity_mw, 0)} MW</b><span class="meta">${tailraceText(s)}</span></span>
      <span class="pot"><span class="meta">Potential ${s.promise === null || s.promise === undefined ? "–" : fmt(s.promise)}</span>
        <span class="prob-track"><span class="prob-fill" style="width:${Math.round((s.promise || 0) * 100)}%"></span></span></span>
      <span class="act">${actionText(s)}</span></button></li>`).join("");
  const others = {};
  DATA.sites.filter(s => isUncertain(s) && s.river !== CAMPAIGN_RIVER)
    .forEach(s => { (others[s.river] = others[s.river] || []).push(s); });
  const rows = Object.entries(others).sort((a, b) => b[1].length - a[1].length);
  $("others-count").textContent = rows.reduce((m, r) => m + r[1].length, 0);
  $("others").innerHTML = rows.map(([r, l]) => `<li><button type="button" class="river-row" data-river="${esc(r)}">
      <b>${l.length}</b><span>${esc(r)}<span class="meta">${l.slice(0, 2).map(s => esc(s.name)).join(", ")}${l.length > 2 ? ` and ${l.length - 2} more` : ""}</span></span>
      <span class="link">See on the map</span></button></li>`).join("");
  buildSoft();
  $("field").querySelectorAll("[data-id]").forEach(b => b.onclick = () => showSummary(b.dataset.id));
  $("others").querySelectorAll("[data-river]").forEach(b => b.onclick = () => goRiver(b.dataset.river));
}
// the team's scoreboard: remaining plants ranked by depth x velocity x width x bed factor
function buildSoft() {
  const el = $("soft");
  const w = DATA.config.soft ? DATA.config.soft.max_width_m : 70;
  $("soft-width").textContent = w;
  const list = DATA.sites.filter(s => s.soft_rank && !isGone(s)).sort((x, y) => x.soft_rank - y.soft_rank);
  $("soft-count").textContent = list.length;
  // the team's preference: 20–30 m wide at the placement; the narrowest section is where a zone goes
  const narrow = s => { const z = (s.zones || []).map(x => x.width).filter(v => v); return z.length ? Math.min(...z) : null; };
  el.innerHTML = list.map((s, i) => `<li><button type="button" class="best-row" data-id="${s.id}">
      <span class="rank">${i + 1}</span>
      <span><b>${esc(s.name)}</b><span class="meta">${esc(s.river)}. ${esc(classLabel(s))}. Width ${fmt(s.B, 0)} m${narrow(s) !== null ? `, narrowest ${fmt(narrow(s), 0)} m` : ""}${narrow(s) >= 20 && narrow(s) <= 30 ? " (ideal width)" : ""}${s.deposits ? ". Banks: " + esc(s.deposits) : ""}</span></span>
      <span class="val">${s.soft_score === null || s.soft_score === undefined ? "–" : Math.round(s.soft_score * 100) + " %"}</span></button></li>`).join("");
  el.querySelectorAll("[data-id]").forEach(b => b.onclick = () => showSummary(b.dataset.id));
}
function tailraceText(s) {
  return s.tailrace ? `Tailrace depth estimate ${fmt(s.tailrace.h_nominal, 1)} m` : "No tailrace estimate";
}
// the measurement as written in the data, shortened to the instrument name
function actionText(s) {
  return s.next_measurement ? esc(s.next_measurement.measurement.split(":")[0]) : "–";
}

// ------------------------------------------------------------------ list view
// The accessible equivalent of the map: the same plants as rows, filterable and searchable.
const TABS = [
  { k: "uncertain", label: "Uncertain", test: isUncertain },
  { k: "suitable", label: "Suitable", test: s => s.class === "suitable" && !isGone(s) },
  { k: "out", label: "Ruled out", test: s => s.class === "unsuitable" || s.class === "not_assessed" },
  { k: "all", label: "All", test: () => true },
];

function buildListTabs() {
  $("list-tabs").innerHTML = TABS.map(t => {
    const n = DATA.sites.filter(t.test).length;
    const on = t.k === listTab;
    return `<button type="button" role="tab" id="lt-${t.k}" data-tab="${t.k}"
      aria-selected="${on}" aria-controls="list-panel" tabindex="${on ? 0 : -1}">${t.label} ${n}</button>`;
  }).join("");
  const btns = [...$("list-tabs").querySelectorAll("button")];
  btns.forEach((b, i) => {
    b.onclick = () => { listTab = b.dataset.tab; buildListTabs(); buildTable(); b.focus(); };
    b.onkeydown = e => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      btns[(i + d + btns.length) % btns.length].click();
    };
  });
  $("list-panel").setAttribute("aria-labelledby", "lt-" + listTab);
}

// Sorting and filtering of the list, ported from the team's all-sites table.
const LIST_COLS = [
  { h: "Plant", v: s => s.name },
  { h: "River", v: s => s.river, t: s => esc(s.river) },
  { h: "MW", v: s => s.capacity_mw, t: s => fmt(s.capacity_mw, 0), num: true, desc: true },
  { h: "Class", v: s => s.class, t: s => classBadge(s) },
  { h: "P(suitable)", v: s => s.mc.P_suitable, t: s => fmt(s.mc.P_suitable), num: true, desc: true },
  { h: "Next measurement, or why it was ruled out", long: true,
    v: s => s.next_measurement ? s.next_measurement.measurement : s.reason || "",
    t: s => s.next_measurement ? esc(s.next_measurement.measurement) : outStep(s) ? `${SHORT[outStep(s)]}: ${esc(s.reason)}` : "–" },
  { h: "Potential", v: s => s.promise, t: s => fmt(s.promise), num: true, desc: true },
  { h: "P(depth)", v: s => impounded(s) ? null : s.mc.P_depth, t: s => impounded(s) ? `<span title="${IMP_SHORT}">–</span>` : fmt(s.mc.P_depth), num: true, desc: true },
  { h: "P(velocity)", v: s => impounded(s) ? null : s.mc.P_velocity, t: s => impounded(s) ? `<span title="${IMP_SHORT}">–</span>` : fmt(s.mc.P_velocity), num: true, desc: true },
  { h: "h(Q95) m", v: s => impounded(s) ? null : s.mc.h95_nominal, t: s => impounded(s) ? `<span title="${IMP_SHORT}">–</span>` : fmt(s.mc.h95_nominal), num: true, desc: true },
  { h: "Tailrace depth m", v: s => s.tailrace && s.tailrace.h_nominal, t: s => fmt(s.tailrace && s.tailrace.h_nominal, 1), num: true, desc: true },
  { h: "v(Q50) m/s", v: s => impounded(s) ? null : s.mc.v50_nominal, t: s => impounded(s) ? `<span title="${IMP_SHORT}">–</span>` : fmt(s.mc.v50_nominal), num: true, desc: true },
  { h: "Q50 m³/s", v: s => s.Q50, t: s => fmt(s.Q50, 0), num: true, desc: true },
  { h: "Q95 m³/s", v: s => s.Q95, t: s => fmt(s.Q95, 0), num: true, desc: true },
  { h: "Width m", v: s => s.B, t: s => fmt(s.B, 0), num: true },
  { h: "Head m", v: s => s.tailrace && s.tailrace.head_m, t: s => fmt(s.tailrace && s.tailrace.head_m, 0), num: true, desc: true },
  { h: "Bank deposit (SGU)", v: s => (SGU[s.id] || {}).text || "", t: s => esc((SGU[s.id] || {}).text || "–") },
  { h: "P(width ok)", v: s => s.P_width, t: s => fmt(s.P_width), num: true, desc: true },
  { h: "Bed factor", v: s => s.bed_factor, t: s => fmt(s.bed_factor), num: true },
  { h: "Score", v: s => s.soft_score, t: s => fmt(s.soft_score), num: true, desc: true },
  { h: "Relevance", v: s => s.relevance, t: s => esc(s.relevance) },
  { h: "JRC id", v: s => s.jrc_id, t: s => esc(s.jrc_id) },
];
const listSort = { col: -1, dir: 1, river: "", mwMin: null, mwMax: null };

function wireListFilters() {
  $("list-river").innerHTML = `<option value="">All rivers</option>` + [...new Set(DATA.sites.map(s => s.river).filter(Boolean))]
    .sort((x, y) => x.localeCompare(y, "sv")).map(r => `<option>${esc(r)}</option>`).join("");
  $("list-sort").innerHTML = `<option value="-1">Original order</option>` + LIST_COLS.map((c, i) => `<option value="${i}">${c.h}</option>`).join("");
  $("list-river").onchange = e => { listSort.river = e.target.value; buildTable(); };
  $("list-sort").onchange = e => sortBy(+e.target.value);
  $("list-dir").onclick = () => { listSort.dir *= -1; buildTable(); };
  const num = v => (v === "" ? null : Number(v));
  $("list-mw-min").oninput = e => { listSort.mwMin = num(e.target.value); buildTable(); };
  $("list-mw-max").oninput = e => { listSort.mwMax = num(e.target.value); buildTable(); };
}
function sortBy(i) {
  listSort.col = i;
  listSort.dir = LIST_COLS[i] && LIST_COLS[i].desc ? -1 : 1;
  buildTable();
}

function buildTable() {
  const tab = TABS.find(t => t.k === listTab) || TABS[0];
  const q = ($("list-search").value || "").trim().toLowerCase();
  const sites = (showDiscarded ? goneSites() : criteria.size ? ranked() : DATA.sites.filter(tab.test))
    .filter(s => !q || (s.name + " " + s.river).toLowerCase().includes(q))
    .filter(s => (!listSort.river || s.river === listSort.river)
      && (listSort.mwMin === null || s.capacity_mw >= listSort.mwMin)
      && (listSort.mwMax === null || s.capacity_mw <= listSort.mwMax));
  const by = LIST_COLS[listSort.col];
  if (by) sites.sort((a, b) => {
    const x = by.v(a), y = by.v(b), none = v => v === null || v === undefined || v === "" || Number.isNaN(v);
    if (none(x) || none(y)) return none(x) - none(y); // missing values last either way
    return (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "sv")) * listSort.dir;
  });
  $("list-sort").value = listSort.col;
  $("list-dir").textContent = listSort.dir < 0 ? "High first ↓" : "Low first ↑";
  $("list-dir").disabled = !by;
  const head = LIST_COLS.map((c, i) => {
    const on = i === listSort.col;
    return `<th scope="col" aria-sort="${on ? (listSort.dir < 0 ? "descending" : "ascending") : "none"}">
      <button type="button" class="th-sort" data-col="${i}">${c.h}${on ? (listSort.dir < 0 ? " ▼" : " ▲") : ""}</button></th>`;
  }).join("");
  const rows = sites.map(s => `<tr data-id="${s.id}" aria-current="${s.id === selected}">
      <th scope="row">${esc(s.name)}</th>${LIST_COLS.slice(1).map(c =>
        `<td class="${c.num ? "num" : c.long ? "long" : ""}">${c.t(s)}</td>`).join("")}</tr>`).join("");
  const t = $("table");
  t.innerHTML = `<caption>${sites.length} of ${DATA.sites.length} plants. Choose a row to see the plant in the panel.</caption>
    <thead><tr>${head}</tr></thead>
    <tbody>${rows || `<tr><td colspan="${LIST_COLS.length}" class="empty">No plant matches these filters.</td></tr>`}</tbody>`;
  t.querySelectorAll("button[data-col]").forEach(b => b.onclick = () => {
    const i = +b.dataset.col;
    if (i === listSort.col) { listSort.dir *= -1; buildTable(); } else sortBy(i);
    const again = t.querySelector(`button[data-col="${i}"]`);
    if (again) again.focus();
  });
  t.querySelectorAll("tbody tr[data-id]").forEach(tr => {
    tr.tabIndex = 0;
    tr.onclick = () => showSummary(tr.dataset.id);
    tr.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showSummary(tr.dataset.id); } };
  });
  $("list-title").textContent = showDiscarded ? "Discarded plants" : criteria.size ? `Plants matching ${criteriaName().toLowerCase()}, best first` : `${tab.label} plants`;
  $("list-tabs").hidden = criteria.size > 0 || showDiscarded;
}

// ------------------------------------------------------------------ fact sheet
function showFactsheet(id, opts = {}) {
  const s = DATA.sites.find(x => x.id === id);
  focusId = id;
  const c = DATA.config.criteria;
  const el = $("factsheet");
  const has = v => v !== "" && v !== null && v !== undefined;
  selected = id;
  $("fs-crumb").innerHTML = `Sweden (${DATA.sites.length}) &rsaquo; ${esc(s.river)} &rsaquo; <b id="fs-name">${esc(s.name)}</b>`;
  el.scrollTop = 0;
  el.innerHTML = `
    <div class="card fs-head">
      <div class="fs-title"><h2>${esc(s.name)}</h2> ${classBadge(s)} ${valuePill(s)}</div>
      <p class="sub">${esc(s.river)}, ${fmt(s.capacity_mw, 0)} MW, type ${esc(s.type)}${s.comment ? ". " + esc(s.comment) : ""}</p>
      <p><b>Relevance ${RELEVANCE[s.relevance]}.</b> ${esc(s.relevance_reason)}</p>
      ${s.next_measurement ? `<div class="note-box"><span><b>Recommended next measurement:</b> ${esc(s.next_measurement.measurement)}</span>
        <span>${esc(s.next_measurement.why)}</span>
        ${s.next_measurement.blind_spot ? `<span><b>Blind spot:</b> ${esc(s.next_measurement.blind_spot)}</span>` : ""}
        ${s.next_measurement.then ? `<span><b>Then:</b> ${esc(s.next_measurement.then.measurement)}</span>` : ""}</div>` : ""}
      ${(s.warnings || []).map(v => `<div class="note-box warn"><span><b>Warning.</b> ${esc(v)}</span></div>`).join("")}
      ${GEOM[s.id] && GEOM[s.id].src === "osm" ? `<div class="note-box"><span><b>River too narrow for SWORD.</b> The line is the OpenStreetMap waterway nearest the plant: draw the outlet and banks on the satellite image (switch years to see low water).</span></div>` : ""}
      ${s.p_manual ? `<div class="note-box warn"><span><b>P(suitable) set by hand to ${fmt(s.p_manual.p)}</b>${s.p_manual.by ? ` by ${esc(s.p_manual.by)}` : ""}${s.p_manual.note ? `: ${esc(s.p_manual.note)}` : ""}.</span>
        <span>The screening gave: ${esc(s.p_manual.computed.reason)}. Change or clear it under "Set P(suitable) by hand" in the reach tools.</span></div>`
        : outStep(s) ? `<div class="note-box quiet"><span><b>Ruled out at ${SHORT[outStep(s)]}:</b> ${esc(s.reason)}</span></div>` : ""}
    </div>
    <div class="fs-grid">
      <div class="card">
        <h3>Criteria</h3>
        <dl class="kv">
          <dt>Depth basis</dt><dd>${s.depth_basis}</dd>
          ${SGU[s.id] ? `<dt>Deposits beside the river</dt><dd>${SGU[s.id].text}<br><span class="sub">SGU soil map along the 1 km reach (${SGU[s.id].n} bank points; water and unclassified left out). It shows the banks, not the bed: till, bedrock and gravel suggest a hard, stable bed; sand and silt a bed that can scour and fill in; fill is embankments or the tailrace.</span></dd>` : ""}
          ${impounded(s) ? `</dl><p class="sub">${impText(s)}</p><dl class="kv">` : `
          <dt>Mean depth at Q95</dt><dd>${fmt(s.mc.h95_nominal)} m (local requirement ≥ ${fmt(c.min_depth_m, 1)} m)</dd>
          <dt>Local depth, 5–95 %</dt><dd>${fmt(s.mc.h95_p05_p95[0])} – ${fmt(s.mc.h95_p05_p95[1])} m</dd>
          <dt>Mean velocity at Q50</dt><dd>${fmt(s.mc.v50_nominal)} m/s (requirement &gt; ${fmt(c.min_velocity_ms, 1)} m/s)</dd>
          <dt>Local velocity, 5–95 %</dt><dd>${fmt(s.mc.v50_p05_p95[0])} – ${fmt(s.mc.v50_p05_p95[1])} m/s</dd>
        `}
        </dl>
        ${impounded(s) ? "" : `<div class="probs">${[["P(depth)", s.mc.P_depth], ["P(velocity)", s.mc.P_velocity], ["<b>P(suitable)</b>", s.mc.P_suitable]]
          .map(([l, v]) => `<span>${l}</span><span class="prob-track"><span class="prob-fill" style="width:${Math.round((v || 0) * 100)}%;background:${probColor(v)}"></span></span><span class="prob-val">${fmt(v)}</span>`).join("")}</div>`}
        <h3>Inputs</h3>
        <dl class="kv">
          <dt>Q50 / Q95</dt><dd>${fmt(s.Q50, 0)} / ${fmt(s.Q95, 0)} m³/s</dd>
          <dt>Width B</dt><dd>${fmt(s.B, 0)} m</dd>
          <dt>Slope S</dt><dd>${fmt(s.S * 1000, 2)} ‰</dd>
          <dt>Flow source</dt><dd>${s.flow_source || "–"}</dd>
          <dt>Estimate level</dt><dd>${s.flow_level || "–"}</dd>
        </dl>
        <details><summary>All inputs</summary>
        <dl class="kv">
          <dt>Q50 / Q95</dt><dd>${fmt(s.Q50, 0)} / ${fmt(s.Q95, 0)} m³/s</dd>
          <dt>Width B</dt><dd>${fmt(s.B, 0)} m${s.manual_widths && s.manual_widths.length ? ` <span class="sub">(${s.B_source}; SWORD alone ${fmt(s.B_sword, 0)} m)</span>` : ""}</dd>
          <dt>Slope S</dt><dd>${fmt(s.S * 1000, 2)} ‰${s.S_range ? ` <span class="sub">(drawn ${fmt(s.S_range[0] * 1000, 2)}–${fmt(s.S_range[1] * 1000, 2)} ‰)</span>` : ""}</dd>
          ${s.mc_basis ? `<dt>Manning at</dt><dd>${s.mc_basis}</dd>` : ""}
          ${s.banks ? `<dt>Banks (indicator)</dt><dd>${s.banks.text}</dd>` : ""}
          <dt>Flow source</dt><dd>${s.flow_source || "–"}</dd>
          <dt>Flow estimate level</dt><dd>${s.flow_level || "–"}</dd>
          <dt>Slope from</dt><dd>${s.S_source || "–"}</dd>
          <dt>Model basis</dt><dd>${esc(s.mc_basis || "–")}</dd>
          <dt>Catchment area</dt><dd>${s.facc_km2 ? fmt(s.facc_km2, 0) + " km² (SWORD)" : "–"}</dd>
          <dt>Water-surface variation</dt><dd>${s.wse_range_swot_m ? fmt(s.wse_range_swot_m, 1) + " m (SWOT p10–p90)" : "–"}</dd>
          <dt>Lake/reservoir downstream</dt><dd>${has(s.lake_within_m) ? fmt(s.lake_within_m, 0) + " m" : "none within 2 km"}</dd>
          <dt>Next dam downstream</dt><dd>${has(s.dam_within_m) ? fmt(s.dam_within_m, 0) + " m" : "none within 15 km"}</dd>
          <dt>Outlet</dt><dd>${fmt(s.lat, 4)}, ${fmt(s.lon, 4)} – ${s.outlet_source || "–"}</dd>
          ${s.tailrace ? `<dt>Tailrace depth (turbine flow)</dt><dd>${fmt(s.tailrace.h_nominal, 1)} m (90 %: ${fmt(s.tailrace.h_p05_p95[0], 1)}–${fmt(s.tailrace.h_p05_p95[1], 1)} m),
            P(≥ ${fmt(c.min_depth_m, 0)} m) = ${fmt(s.tailrace.P_depth)}<br><span class="sub">Q<sub>design</sub> = P/(ρgHη) = ${fmt(s.tailrace.Q_design, 0)} m³/s with head ${fmt(s.tailrace.head_m, 0)} m (${s.tailrace.head_source})${s.tailrace.Q_capped ? ", capped at 2.5 × Q50" : ""}; depth = Q/(B·v), v = 1–2 m/s</span></dd>` : ""}
          <dt>Width uncertainty</dt><dd>±${fmt((s.B_rel || DATA.config.uncertainty.B_rel) * 100, 0)} %</dd>
          <dt>JRC id</dt><dd>${s.jrc_id}</dd>
          <dt>JRC coordinate</dt><dd>${s.jrc_lat ? fmt(s.jrc_lat, 3) + ", " + fmt(s.jrc_lon, 3) : "–"}</dd>
        </dl>
        </details>
      </div>
      <div class="card">
        <h3>Flow duration curve</h3>
        <div class="chart" id="dc"></div>
        <p class="sub" style="font-size:12px">Source: ${esc(s.duration.source || "–")}</p>
      </div>
      <div class="card">
        <h3>What drives the uncertainty?</h3>
        <div class="chart" id="sens"></div>
        <p class="sub" style="font-size:12px">Share of the variance in the outcome for ${esc(s.mc.sensitivity_target || "–")} that disappears if the parameter were known exactly (normalised to 100 %). The longest bar is what is worth measuring.</p>
        <h3>Sources</h3>
        <table class="plain"><tbody>
          <tr><td>Location and capacity</td><td>JRC</td></tr>
          <tr><td>Width and slope</td><td>${esc(s.B_source || "SWORD v17c")}</td></tr>
          <tr><td>Flow</td><td>SMHI ${DATA.config.flow_period || ""}</td></tr>
          <tr><td>Field measurement</td><td>Not measured</td></tr>
        </tbody></table>
      </div>
    </div>
    ${GEOM[s.id] ? `<div class="card reach-card">
      <div><h3>Reach on satellite</h3>
        <p class="sub">${s.auto_channels ? "Banks found automatically in OpenStreetMap, not checked by hand." : "Check that the reach sits on the water the plant releases into."}</p></div>
      <button type="button" class="btn btn-primary btn-lg" id="fs-edit">Edit on the map</button>
    </div>` : ""}`;
  if (s.duration.Q.length) drawDurationCurve($("dc"), s);
  else $("dc").innerHTML = `<p class="empty">No flow data for this site.</p>`;
  drawSensitivity($("sens"), s);
  const btn = $("fs-edit");
  if (btn) btn.onclick = () => { closeFactsheet(); showSummary(id); startEditing(s); };
  if (!opts.keepOpen) openModal("factsheet-overlay", $("fs-close"));
  announce(`Factsheet for ${s.name}. ${CLASS[s.class].label}.`);
  syncUrl();
}

function closeFactsheet() { closeModal("factsheet-overlay"); }

// ------------------------------------------------------------------ panel summary
// Screen 2 of the wireframe: clicking a plant fills the panel, the modal stays shut.
// The 3D flow model exists only for plants listed in data/flow/index.json (written by flow_model.py).
// Green when there is one for this plant, grey and disabled when there is not.
const flowSites = new Set();
const flowReady = fetch("data/flow/index.json", { cache: "no-cache" }).then(r => r.ok ? r.json() : {})
  .then(x => Object.keys(x).forEach(id => flowSites.add(id))) // { "<site id>": {...} }
  .catch(() => {});
function flowButton(s) {
  return flowSites.has(s.id)
    ? `<a class="btn btn-lg flow-3d on" href="flow.html?site=${encodeURIComponent(s.id)}">3D flow model (synthetic bed)</a>`
    : `<button type="button" class="btn btn-lg flow-3d" disabled>3D flow model (synthetic bed)</button>
       <p class="flow-note">No 3D data for this plant yet.</p>`;
}

function showSummary(id) {
  const s = DATA.sites.find(x => x.id === id);
  if (!s) return;
  selected = id;
  river = s.river; view = "river";
  focusId = id;
  setEditing(false);
  const c = DATA.config.criteria;
  const n = s.next_measurement;
  const bar = (label, v) => `<span>${label}</span>
    <span class="prob-track"><span class="prob-fill" style="width:${Math.round((v || 0) * 100)}%;background:${probColor(v)}"></span></span>
    <span class="prob-val">${fmt(v)}</span>`;
  $("panel-plan").hidden = true;
  const host = $("panel-site");
  host.hidden = false;
  host.innerHTML = `
    <div class="panel-section">
      <p><button type="button" class="btn btn-quiet" id="sum-back">&larr; Back to the plan (${DATA.sites.length} plants)</button></p>
      <div class="pcard">
      <div class="fs-title"><h2>${esc(s.name)}</h2> ${classBadge(s)}</div>
      <p class="sub">${esc(s.river)}, ${fmt(s.capacity_mw, 0)} MW, type ${esc(s.type)}, Q50 ${fmt(s.Q50, 0)} / Q95 ${fmt(s.Q95, 0)} m³/s</p>
      <p><b>Relevance ${RELEVANCE[s.relevance]}.</b> ${esc(s.relevance_reason)}</p>
      </div>
      ${n ? `<div class="note-box">
        <span><b>Recommended next measurement:</b> ${esc(n.measurement)} ${valuePill(s)}</span>
        <span>${esc(n.why)}</span>
        ${n.blind_spot ? `<span><b>Blind spot:</b> ${esc(n.blind_spot)}</span>` : ""}
      </div>` : `<div class="note-box quiet"><span>No measurement is recommended: ${esc(s.reason || "this plant left the screening earlier.")}</span></div>`}
      <div class="criteria-box pcard">
      <h3>Does it meet the criteria?</h3>
      ${impounded(s) ? `<p class="sub">${impText(s)}</p>` : `<dl class="kv">
        <dt>Depth at Q95</dt><dd>${fmt(s.mc.h95_nominal)} m <span class="q">(≥ ${fmt(c.min_depth_m, 1)} m required)</span></dd>
        <dt>Velocity at Q50</dt><dd>${fmt(s.mc.v50_nominal)} m/s <span class="q">(&gt; ${fmt(c.min_velocity_ms, 1)} m/s required)</span></dd>
      </dl>
      <div class="probs">
        ${bar("P(depth)", s.mc.P_depth)}
        ${bar("P(velocity)", s.mc.P_velocity)}
        ${bar("<b>P(suitable)</b>", s.mc.P_suitable)}
      </div>`}
      </div>
      ${GEOM[s.id] && GEOM[s.id].src === "osm" ? `<div class="note-box quiet"><span>River too narrow for SWORD: the line is the OpenStreetMap waterway nearest the plant. Draw the outlet and banks to assess it.</span></div>` : ""}
      <div id="flow-slot">${flowButton(s)}</div>
      <div class="two-up">
        <button type="button" class="btn btn-primary btn-lg" id="sum-full">See full factsheet</button>
        ${GEOM[s.id] ? `<button type="button" class="btn btn-lg" id="sum-edit">Edit reach on the map</button>` : ""}
      </div>
      <div class="sum-foot">
        <button type="button" class="btn btn-quiet" id="sum-river">See ${esc(s.river)} characteristics</button>
        <button type="button" class="btn btn-danger" id="sum-discard">Discard plant</button>
      </div>
      <div id="discard-box"></div>
    </div>`;
  $("sum-river").onclick = () => showRiver(s.river);
  wireDiscard(s);
  flowReady.then(() => { if (selected === id) $("flow-slot").innerHTML = flowButton(s); });
  $("sum-back").onclick = clearSummary;
  $("sum-full").onclick = () => showFactsheet(id);
  const e = $("sum-edit");
  if (e) e.onclick = () => startEditing(s);
  // Screen 2 of the wireframe: selecting a plant zooms to the first km below the outlet and draws
  // the reach, the cross-sections and their widths, so you see where the points actually sit.
  // Without SWORD geometry there is nothing to draw, so just centre on the plant.
  if (GEOM[s.id]) { drawReach(s); syncViewSwitch("sat"); }
  else {
    const m = markers[id];
    if (m) map.setView(m.getLatLng(), Math.max(map.getZoom(), 11));
  }
  buildPlanLists(); buildTable();
  announce(`${s.name}. ${CLASS[s.class].label}, P ${fmt(s.mc.P_suitable)}. ${n ? "Next: " + n.measurement : ""}`);
  syncUrl();
}

const probColor = v => v >= 0.8 ? "var(--suitable-fg)" : v >= 0.2 ? "var(--uncertain-fg)" : "var(--fg-muted)";

function clearSummary() {
  selected = null;
  setEditing(false);
  $("panel-site").hidden = true;
  $("panel-site").innerHTML = "";
  $("panel-plan").hidden = false;
  clearReach();
  buildPlanLists(); buildTable();
  syncUrl();
  announce("Back to the plan.");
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

// ------------------------------------------------------------------ reach editor
// Everything is done on the website: drag the yellow 1 km reach onto the river (the SWORD outlet stays as a
// fixed point), drag either bank of a cross-section, measure more often than the ~200 m SWORD nodes, place a
// 10 × 20 m zone, and "Save for everyone": the edit is committed to docs/data/edits.json on GitHub, where an
// Action reruns screening.py and redeploys the site.
const KY = 111320;
const ZONE_COLOR = "#00e5ff";
const BANK_COLOR = "#e0201b", BANK_STRIP_M = 10, BANK_STALE_M = 3;   // bank-slope strips outside each bank
const ZONE_LEN = 20, ZONE_WID = 10;              // m, long side along the flow
const NODE_OVERRIDE_M = 50;                      // a SWORD node this close to a set bank is replaced (as in screening.py)
const REPO = "Emanuel9093/kraftverk-screening", EDITS_PATH = "docs/data/edits.json";
let focusId = null;   // the plant last opened: the "Outlet" map button centres on it
let edit = null, editLayer = null, suppressClick = false, renderQueued = false;

function clearReach() {
  [reachLayer, editLayer, edit && edit.handle, edit && edit.zoneHandle].forEach(l => l && map.removeLayer(l));
  reachLayer = editLayer = null;
  if (reachLegend) { map.removeControl(reachLegend); reachLegend = null; }
  const tools = document.getElementById("reach-tools");
  if (tools) { tools.hidden = true; tools.innerHTML = ""; }
  if (edit) map.off("zoomend", edit.onZoom);
  edit = null;
  if (DATA) buildCrumb();
}

// Local metric frame with the SWORD outlet as origin (x east, y north, metres).
const xyToLL = (x, y) => [edit.o[0] + y / KY, edit.o[1] + x / edit.kx];
const llToXY = (lat, lon) => [(lon - edit.o[1]) * edit.kx, (lat - edit.o[0]) * KY];
const r1 = x => Math.round(x * 10) / 10;

// Position at distance d along the SWORD centreline (before moving).
function lineAt(d) {
  const { xy, D } = edit;
  let i = 1;
  while (i < D.length - 1 && D[i] < d) i++;
  const a = xy[i - 1], b = xy[i];
  const t = Math.min(1, Math.max(0, (d - D[i - 1]) / ((D[i] - D[i - 1]) || 1)));
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

// Banks: [left, right] half widths from the centreline at distance d. SWORD gives half its width on each
// side; banks set on the website replace SWORD nodes within 50 m; linear in between.
function bankAt(d) {
  const keys = Object.keys(edit.over).map(Number);
  const pts = edit.D.map((dd, i) => [Math.round(dd), edit.W[i] / 2, edit.W[i] / 2])
    .filter(p => p[1] > 0 && !keys.some(k => Math.abs(k - p[0]) < NODE_OVERRIDE_M));
  keys.forEach(k => pts.push([k, edit.over[k][0], edit.over[k][1]]));
  pts.sort((a, b) => a[0] - b[0]);
  if (!pts.length) return [5, 5];
  if (d <= pts[0][0]) return [pts[0][1], pts[0][2]];
  for (let i = 1; i < pts.length; i++) {
    if (d <= pts[i][0]) {
      const a = pts[i - 1], b = pts[i], t = (d - a[0]) / ((b[0] - a[0]) || 1);
      return [a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    }
  }
  const z = pts[pts.length - 1];
  return [z[1], z[2]];
}
const widthAt = d => { const [l, r] = bankAt(d); return l + r; };

// each channel can be shorter than the 1 km reach (channels that rejoin): len = its own length in m
function reachEnd() { return Math.min(edit.start + (edit.len || edit.reachLen), edit.D[edit.D.length - 1]); }
function samples() {
  const a0 = edit.start, total = reachEnd();
  let ds;
  if (!edit.spacing) ds = [a0, ...edit.D.filter(d => d > a0 + 1 && d < total - 1), total];
  else { ds = []; for (let d = a0; d < total - 1; d += edit.spacing) ds.push(d); ds.push(total); }
  const S = ds.map(d => { const [bx, by] = lineAt(d); return { d, x: bx + edit.off[0], y: by + edit.off[1] }; });
  S.forEach((s, i) => {
    const a = S[Math.max(0, i - 1)], b = S[Math.min(S.length - 1, i + 1)];
    let ux = b.x - a.x, uy = b.y - a.y; const len = Math.hypot(ux, uy) || 1; ux /= len; uy /= len;
    s.nx = -uy; s.ny = ux;                                   // left normal (looking downstream)
    [s.L, s.R] = bankAt(s.d);
    s.w = s.L + s.R;
    s.ll = xyToLL(s.x, s.y);
    s.lft = [s.x + s.nx * s.L, s.y + s.ny * s.L];
    s.rgt = [s.x - s.nx * s.R, s.y - s.ny * s.R];
    s.cx = (s.lft[0] + s.rgt[0]) / 2; s.cy = (s.lft[1] + s.rgt[1]) / 2;   // middle of the channel
    s.cll = xyToLL(s.cx, s.cy);
  });
  return S;
}

// ---- banks from the OpenStreetMap water areas (the "Map" layer), checked by eye on the satellite image
const OSM_CACHE = {};
const OVERPASS = ["https://overpass.kumi.systems/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter"];
async function osmWaterEdges() {
  const id = edit.site.id;
  if (OSM_CACHE[id]) return OSM_CACHE[id];
  const lls = edit.xy.map(p => xyToLL(p[0], p[1]));
  const lat = lls.map(p => p[0]), lon = lls.map(p => p[1]), pad = 0.004;
  const bb = [Math.min(...lat) - pad, Math.min(...lon) - pad * 2, Math.max(...lat) + pad, Math.max(...lon) + pad * 2].map(v => v.toFixed(5)).join(",");
  const q = `[out:json][timeout:25];(way["natural"="water"](${bb});relation["natural"="water"](${bb});way["waterway"="riverbank"](${bb});relation["waterway"="riverbank"](${bb}););out geom;`;
  let j = null, err = "";
  for (const url of OVERPASS) {                     // public servers are often busy: try the next one
    try {
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 30000);
      const r = await fetch(url, { method: "POST", body: "data=" + encodeURIComponent(q), signal: ctl.signal });
      clearTimeout(timer);
      if (r.ok) { j = await r.json(); break; }
      err = `${new URL(url).host} ${r.status}`;
    } catch (e) { err = `${new URL(url).host} ${e.name === "AbortError" ? "timeout" : e.message}`; }
  }
  if (!j) throw new Error(err);
  const segs = [];
  const addLine = g => { if (!g) return; const xy = g.map(p => llToXY(p.lat, p.lon));
    for (let i = 1; i < xy.length; i++) segs.push([xy[i - 1], xy[i]]); };
  j.elements.forEach(e => { if (e.type === "way") addLine(e.geometry); else (e.members || []).forEach(m => addLine(m.geometry)); });
  return (OSM_CACHE[id] = segs);
}
// Distances along the cross-section's normal (from the SWORD line point) where it crosses a water edge.
function crossings(s, segs, span = 600) {
  const ts = [], ax = s.x - s.nx * span, ay = s.y - s.ny * span, bx = s.x + s.nx * span, by = s.y + s.ny * span;
  for (const [p, q] of segs) {
    const d = (bx - ax) * (q[1] - p[1]) - (by - ay) * (q[0] - p[0]);
    if (Math.abs(d) < 1e-9) continue;
    const u = ((p[0] - ax) * (q[1] - p[1]) - (p[1] - ay) * (q[0] - p[0])) / d;
    const v = ((p[0] - ax) * (by - ay) - (p[1] - ay) * (bx - ax)) / d;
    if (u >= 0 && u <= 1 && v >= 0 && v <= 1) ts.push(-span + u * 2 * span);
  }
  return ts.sort((a, b) => a - b);
}
// ---- automatic channels: every water strip in OpenStreetMap across the reach becomes its own channel.
// Cross-sections every 10 m along the SWORD line; the water intervals on each are linked to the next where they
// overlap. A strip that splits or merges ends there and the following strips start, so channels never overlap and
// short side channels (avstickare) get their own start and length.
const AUTO_STEP = 10, AUTO_MAX_SIDE = 400, AUTO_MIN_W = 3, AUTO_MIN_LEN = 30;
function waterIntervals(s, segs) {
  const ts = crossings(s, segs, AUTO_MAX_SIDE), out = [];
  for (let k = 0; k + 1 < ts.length; k++) {
    const mid = (ts[k] + ts[k + 1]) / 2;
    const inside = ts.filter(t => t > mid).length % 2 === 1;
    if (inside && ts[k + 1] - ts[k] >= AUTO_MIN_W) out.push([ts[k], ts[k + 1]]);   // [right side, left side] along the left normal
  }
  return out;
}
const AUTO_NEAR = 150, AUTO_GAP = 150;
// Release point: water at the SWORD outlet, then a dry stretch, then water again = the first water is the reservoir
// above the dam; without water at the SWORD outlet the reach starts at the first water downstream.
function autoStart(segs) {
  const wet = [];
  for (let d = 0; d <= edit.D[edit.D.length - 1] - 100; d += AUTO_STEP) {
    const [x, y] = lineAt(d), [xa, ya] = lineAt(Math.max(edit.D[0], d - 5)), [xb, yb] = lineAt(d + 5);
    let ux = xb - xa, uy = yb - ya; const n = Math.hypot(ux, uy) || 1;
    const iv = waterIntervals({ x, y, nx: -uy / n, ny: ux / n }, segs);
    wet.push([d, iv.some(([a, b]) => a - AUTO_NEAR <= 0 && 0 <= b + AUTO_NEAR)]);
  }
  if (!wet.length) return 0;
  if (!wet[0][1]) { const f = wet.find(w => w[1]); return f ? f[0] : 0; }
  let gap = null;
  for (const [d, w] of wet) {
    if (!w && gap === null) gap = d;
    else if (w && gap !== null) { if (d - gap >= AUTO_GAP) return d; gap = null; }
  }
  return 0;
}
function detectChannels(segs) {
  const a0 = autoStart(segs), a1 = Math.min(a0 + edit.reachLen, edit.D[edit.D.length - 1]);
  const secs = [];
  for (let d = a0; d <= a1 + 0.01; d += AUTO_STEP) {
    const [x, y] = lineAt(d), [xa, ya] = lineAt(Math.max(edit.D[0], d - 5)), [xb, yb] = lineAt(Math.min(edit.D[edit.D.length - 1], d + 5));
    let ux = xb - xa, uy = yb - ya; const n = Math.hypot(ux, uy) || 1; ux /= n; uy /= n;
    const sec = { d, x, y, nx: -uy, ny: ux };
    sec.iv = waterIntervals(sec, segs);
    secs.push(sec);
  }
  const overlap = (p, q) => Math.min(p[1], q[1]) - Math.max(p[0], q[0]) > 0;
  const chains = [];
  let open = new Map();                                   // interval index in the previous section -> chain
  secs.forEach((sec, i) => {
    const prev = i ? secs[i - 1] : null, next = new Map();
    sec.iv.forEach((iv, j) => {
      const preds = prev ? prev.iv.map((p, k) => overlap(p, iv) ? k : -1).filter(k => k >= 0) : [];
      const succOfPred = preds.length === 1 ? sec.iv.filter(q => overlap(prev.iv[preds[0]], q)).length : 0;
      let ch;
      if (preds.length === 1 && succOfPred === 1 && open.has(preds[0])) ch = open.get(preds[0]);   // the same strip continues
      else { ch = { pts: [] }; chains.push(ch); }                                                    // split, merge or new strip
      ch.pts.push([sec.d, iv[1], -iv[0]]);                 // d, left half-width, right half-width (from the SWORD line)
      next.set(j, ch);
    });
    open = next;
  });
  return chains
    .map(c => ({ c, len: c.pts[c.pts.length - 1][0] - c.pts[0][0] }))
    .filter(o => o.len >= AUTO_MIN_LEN)
    .sort((p, q) => q.len - p.len)
    .map(({ c, len }) => {
      const over = {};
      c.pts.forEach((p, k) => { if (k % 3 === 0 || k === c.pts.length - 1) over[Math.round(p[0])] = [r1(p[1]), r1(p[2])]; });
      return { start: c.pts[0][0], off: [0, 0], over, share: null, len: len >= edit.reachLen - 1 ? null : len };
    });
}
async function autoChannels(auto) {
  const msg = document.getElementById("rt-osm-msg");
  const site = edit.site.id;
  if (msg) msg.textContent = "Finding the water channels in OpenStreetMap…";
  try {
    const segs = await osmWaterEdges();
    if (!edit || edit.site.id !== site) return;
    const chs = segs.length ? detectChannels(segs) : [];
    if (!chs.length) { if (msg) msg.textContent = "OpenStreetMap has no water mapped along this reach – set the banks by hand on the satellite image."; return; }
    edit.chs = chs; edit.ai = 0;
    const short = chs.filter(c => c.len).length;
    if (msg) msg.textContent = `${auto ? "Found automatically: " : ""}${chs.length} channel${chs.length > 1 ? "s" : ""} from the OpenStreetMap water edge` +
      (short ? ` (${short} shorter than the reach – side channels or strips that split or merge)` : "") +
      ". Check them against the satellite image and drag the banks where they differ.";
    buildChannelRow(); renderEdit();
  } catch (e) { if (msg) msg.textContent = "Could not reach OpenStreetMap (" + e.message + "). Try the button again in a minute."; }
}

async function autoBanksOSM() {
  const msg = document.getElementById("rt-osm-msg");
  msg.textContent = "Fetching water areas from OpenStreetMap…";
  try {
    const segs = await osmWaterEdges();
    if (!segs.length) { msg.textContent = "OpenStreetMap has no water area here – set the banks by hand on the satellite image."; return; }
    let n = 0, miss = 0;
    samples().forEach(s => {
      const ts = crossings(s, segs), tc = (s.L - s.R) / 2;    // probe from the current middle of the channel
      const above = ts.filter(t => t > tc), below = ts.filter(t => t < tc);
      if (above.length % 2 === 0 || !below.length) { miss++; return; }   // the middle is not on water
      const l = above[0], r = -below[below.length - 1];
      if (l + r < 1) { miss++; return; }
      edit.over[Math.round(s.d)] = [r1(l), r1(r)]; n++;
    });
    msg.textContent = `Banks set at ${n} cross-section${n === 1 ? "" : "s"} from the OpenStreetMap water edge` +
      (miss ? `; ${miss} skipped (middle not on mapped water – drag them by hand)` : "") + ". Check them against the satellite image.";
    renderEdit();
  } catch (e) { msg.textContent = "Could not reach OpenStreetMap (" + e.message + "). Try again in a minute."; }
}

// Nearest point on the (moved) centreline: distance along it, offset from it and flow angle.
function nearestOnLine(S, x, y) {
  let best = null;
  for (let i = 1; i < S.length; i++) {
    const a = S[i - 1], b = S[i], dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy || 1;
    const t = Math.min(1, Math.max(0, ((x - a.x) * dx + (y - a.y) * dy) / L2));
    const px = a.x + dx * t, py = a.y + dy * t, dist = Math.hypot(x - px, y - py);
    if (!best || dist < best.dist) best = { dist, d: a.d + (b.d - a.d) * t, angle: Math.atan2(dy, dx) * 180 / Math.PI };
  }
  return best;
}

// Distance along the whole SWORD line (shifted by the current offset) nearest to (x, y).
function nearestAlongLine(x, y) {
  let best = null;
  for (let i = 1; i < edit.xy.length; i++) {
    const ax = edit.xy[i - 1][0] + edit.off[0], ay = edit.xy[i - 1][1] + edit.off[1];
    const dx = edit.xy[i][0] - edit.xy[i - 1][0], dy = edit.xy[i][1] - edit.xy[i - 1][1], L2 = dx * dx + dy * dy || 1;
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / L2));
    const dist = Math.hypot(x - ax - dx * t, y - ay - dy * t);
    if (!best || dist < best.dist) best = { dist, d: edit.D[i - 1] + (edit.D[i] - edit.D[i - 1]) * t };
  }
  return best ? best.d : 0;
}

// A place ruled out for the suggested zone covers ZONE_EXCL_M up and down the river (same rule in screening.py).
const ZONE_EXCL_M = 30;
const ruledOut = (i, d) => (edit.excl || []).some(([c, x]) => c === i + 1 && Math.abs(x - d) <= ZONE_EXCL_M);
// Narrowest cross-section of each channel that still holds the 10 m wide zone (with 1 m to spare on each side).
function suggestedZones() {
  return edit.chs.map((c, i) => withChannel(i, () => {
    const all = samples(), S = (all.length > 2 ? all.slice(1, -1) : all).filter(s => s.w >= ZONE_WID + 2 && !ruledOut(i, s.d));   // ends sit where strips split or merge
    if (!S.length) return null;
    const score = s => { const p = profileAt(i, s.d); return p ? p.v50_lo + p.v50 * 1e-3 : null; };   // fastest water where the zone fits, with the low end of the slope
    const withP = S.filter(s => score(s) !== null);
    const s = withP.length ? withP.reduce((a, b) => (score(b) > score(a) ? b : a)) : S.reduce((a, b) => (b.w < a.w ? b : a));
    return { ch: i, d: s.d, w: s.w, c: s.cll, angle: Math.atan2(-s.nx, s.ny) * 180 / Math.PI, p: withP.length ? profileAt(i, s.d) : null };
  })).filter(Boolean);
}

function ruleOut(z) {
  edit.excl = edit.excl || [];
  edit.excl.push([z.ch + 1, Math.round(z.d)]);
  announce(`Place ${Math.round(z.d - edit.chs[z.ch].start)} m below the start ruled out for the zone. Save for everyone to use it in the screening.`);
  renderEdit();
}
function zoneCornersXY(z) {
  const [cx, cy] = llToXY(z.c[0], z.c[1]), r = z.angle * Math.PI / 180;
  const ux = Math.cos(r), uy = Math.sin(r), hl = ZONE_LEN / 2, hw = ZONE_WID / 2;
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [cx + a * hl * ux - b * hw * uy, cy + a * hl * uy + b * hw * ux]);
}

function insidePoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Drag a vector layer with the mouse; document-level listeners survive the layer being redrawn.
// onMove gets the step (dx, dy) in metres and the new position (x, y) in the local frame.
function dragShape(layer, onMove) {
  layer.on("mousedown", e => {
    if (e.originalEvent.button !== 0) return;
    L.DomEvent.stop(e);
    map.dragging.disable();
    let last = e.latlng;
    const move = ev => {
      const p = map.mouseEventToLatLng(ev);
      const [x, y] = llToXY(p.lat, p.lng);
      onMove((p.lng - last.lng) * edit.kx, (p.lat - last.lat) * KY, x, y);
      last = p;
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      map.dragging.enable();
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 60);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; if (edit) renderEdit(); });
}

// ---- edit record: what is saved for everyone (docs/data/edits.json) and kept as a draft in this browser
const sortedOver = o => Object.entries(o || {}).map(([d, lr]) => [Number(d), r1(lr[0]), r1(lr[1])]).sort((a, b) => a[0] - b[0]);
// A plant can have several channels (e.g. tailrace and old riverbed with land between). Each channel has its own
// release point (start, m along the SWORD line), sideways shift (off) and banks (over: {d: [left, right]}), and
// optionally its share of the flow in %. One channel is saved in the old flat form, several as "channels".
function channelRecord(c) {
  const rec = {};
  if (Math.abs(c.start) >= 1) rec.start = Math.round(c.start);
  if (Math.hypot(c.off[0], c.off[1]) >= 1) rec.off = [r1(c.off[0]), r1(c.off[1])];
  const w = sortedOver(c.over);
  if (w.length) rec.widths = w;
  if (c.share != null && c.share !== "") rec.share = Number(c.share);
  if (c.len) rec.len = Math.round(c.len);
  return rec;
}
function recordOf(e) {
  const chs = e.chs.map(channelRecord);
  const rec = chs.length > 1 ? { channels: chs } : { ...chs[0] };
  delete rec.share;
  if (chs.length > 1) rec.channels = chs;
  if (e.zone) rec.zone = { c: [+e.zone.c[0].toFixed(6), +e.zone.c[1].toFixed(6)], angle: Math.round(e.zone.angle) };
  // places ruled out for the suggested zone (rocks, a weir): [channel (1 = first), metres along the river]
  if (e.excl && e.excl.length) rec.zone_excluded = e.excl.map(([c, d]) => [c, Math.round(d)]);
  // P(suitable) set by hand (e.g. 0 where the outlet is a submerged tunnel), with the reason
  if (e.pset && e.pset.p !== null && e.pset.p !== "" && !isNaN(e.pset.p))
    rec.p_suitable = { p: Math.max(0, Math.min(1, Number(e.pset.p))), note: (e.pset.note || "").trim() };
  return rec;
}
const sameRecord = (a, b) => JSON.stringify(recordOf(a)) === JSON.stringify(recordOf(b));
const channelState = c => ({
  start: c.start || 0,
  off: c.off ? c.off.slice() : [0, 0],
  over: Object.fromEntries((c.widths || []).map(([d, l, r]) => [Math.round(d), [l, r]])),
  share: c.share ?? null,
  len: c.len || null,
});
function stateFromRecord(rec) {
  rec = rec || {};
  return {
    chs: (rec.channels && rec.channels.length ? rec.channels : [rec]).map(channelState),
    zone: rec.zone ? { c: rec.zone.c.slice(), angle: rec.zone.angle } : null,
    excl: (rec.zone_excluded || []).map(x => x.slice()),
    pset: rec.p_suitable ? { p: rec.p_suitable.p, note: rec.p_suitable.note || "" } : { p: null, note: "" },
  };
}
// edit.start / edit.off / edit.over refer to the active channel.
function bindActiveChannel(e) {
  ["start", "off", "over", "share", "len"].forEach(k => Object.defineProperty(e, k, {
    get() { return this.chs[this.ai][k]; }, set(v) { this.chs[this.ai][k] = v; }, configurable: true }));
}
// Cross-section of the screening's profile (Lantmäteriet water-surface slope, Manning per section) nearest
// chainage d of channel i; null when the plant has no profile or none lies within 6 m (channels moved since).
function profileAt(i, d) {
  const P = (edit.site.profile || []).filter(p => p.channel === i + 1);
  let best = null;
  P.forEach(p => { if (Math.abs(p.d - d) <= 6 && (!best || Math.abs(p.d - d) < Math.abs(best.d - d))) best = p; });
  return best;
}
// Bank angles [left, right] (degrees) from Lantmäteriet's ground model at chainage d of channel i, read from
// dem_profiles.json, so they show also where the model sets the water flat and no slope exists.
function demChannel(i) {
  const rec = DEM[edit.site.id];
  return rec && rec.channels && rec.channels.length === edit.chs.length ? rec.channels[i] : null;
}
function bankDegAt(i, d) {
  const c = demChannel(i);
  if (!c || !c.bank) return null;
  let k = -1;
  c.d.forEach((x, j) => { if (Math.abs(x - d) <= 6 && (k < 0 || Math.abs(x - d) < Math.abs(c.d[k] - d))) k = j; });
  return k < 0 || !c.bank[k] ? null : c.bank[k].map(b => (b ? b[0] : null));
}
const hasBanks = () => edit.chs.some((c, i) => { const ch = demChannel(i); return ch && ch.bank && ch.bank.some(b => b && b.some(x => x)); });
const permille = S => (S * 1000).toFixed(S < 0.001 ? 2 : 1);
function withChannel(i, fn) { const keep = edit.ai; edit.ai = i; try { return fn(); } finally { edit.ai = keep; } }
// Width of all channels together: at each cross-section the channels present there are added (side by side);
// channels one after the other are not.
function combinedMedianWidth() {
  const acc = {};
  edit.chs.forEach((c, i) => withChannel(i, () => {
    const end = reachEnd();
    for (let d = edit.start; d <= end + 0.01; d += 10) { const k = Math.round(d / 10); acc[k] = (acc[k] || 0) + widthAt(Math.min(d, end)); }
  }));
  const ws = Object.values(acc).sort((a, b) => a - b);
  if (!ws.length) return 0;
  return ws.length % 2 ? ws[(ws.length - 1) / 2] : (ws[ws.length / 2 - 1] + ws[ws.length / 2]) / 2;
}
function medianWidth() {
  const total = reachEnd(), ws = [];
  for (let d = edit.start; d < total; d += 10) ws.push(widthAt(d));
  ws.push(widthAt(total)); ws.sort((a, b) => a - b);
  return ws.length % 2 ? ws[(ws.length - 1) / 2] : (ws[ws.length / 2 - 1] + ws[ws.length / 2]) / 2;
}
function addChannel() {
  // new channel beside the active one: 40 % of its width, placed just to the right of it
  const S = samples(), src = edit.chs[edit.ai];
  const over = {};
  S.forEach(s => {
    const w = Math.max(s.w * 0.4, 10), c = (s.L - s.R) / 2 - (s.w / 2 + w / 2 + 5);
    over[Math.round(s.d)] = [r1(w / 2 + c), r1(w / 2 - c)];
  });
  edit.chs.push({ start: src.start, off: src.off.slice(), over, share: null });
  edit.ai = edit.chs.length - 1;
}
function saveDraft() {
  const key = "draft:" + edit.site.id;
  try {
    if (sameRecord(edit, edit.saved)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(recordOf(edit)));
    localStorage.setItem("reach:view2", JSON.stringify({ spacing: edit.spacing, showWidths: edit.showWidths, showBanks: edit.showBanks }));
  } catch (e) { /* private mode */ }
}

function renderEdit() {
  if (editLayer) map.removeLayer(editLayer);
  const S = samples(), warn = resolve("var(--warn)"), layers = [];
  const polyXY = S.map(s => s.lft).concat(S.map(s => s.rgt).reverse());
  const allPolys = [polyXY];
  edit.chs.forEach((c, i) => {
    if (i === edit.ai) return;
    const Si = withChannel(i, samples);
    const pXY = Si.map(s => s.lft).concat(Si.map(s => s.rgt).reverse());
    allPolys.push(pXY);
    const other = L.polygon(pXY.map(p => xyToLL(p[0], p[1])), { color: warn, weight: 2, dashArray: "6 4", fillColor: warn,
      fillOpacity: 0.18, bubblingMouseEvents: false })
      .bindTooltip(`Channel ${i + 1} – click to edit it`, { sticky: true });
    other.on("click", () => { edit.ai = i; buildChannelRow(); renderEdit(); });
    layers.push(other);
  });
  const polyLL = polyXY.map(p => xyToLL(p[0], p[1]));
  const shape = L.polygon(polyLL, { color: warn, weight: 2, fillColor: warn, fillOpacity: 0.3, bubblingMouseEvents: false, className: "drag-shape" })
    .bindTooltip(edit.chs.length > 1 ? `Channel ${edit.ai + 1} – drag to shift it sideways` : "Drag to move the assessed reach", { sticky: true });
  dragShape(shape, (dx, dy) => { edit.off[0] += dx; edit.off[1] += dy; scheduleRender(); });
  layers.push(shape);
  layers.push(L.polyline(S.map(s => s.cll), { color: warn, weight: 2, interactive: false }));

  // Bank slope from Lantmäteriet's ground model, drawn where it was measured: from the laser shoreline (the first
  // ground 0.15 m above the water) BANK_STRIP_M up the bank, darker where steeper. The banks as they were when
  // fetch_dem.py ran are kept in dem_profiles.json; where they have been moved since (or the reach no longer
  // covers the section) the strip is faded: the angle belongs to the old banks until fetch_dem.py runs again.
  if (edit.showBanks) {
    const c = demChannel(edit.ai), stale = { n: 0, all: 0 };
    if (c && c.bank && c.lr) {
      const geo = c.d.map((d, k) => {
        const p = lineAt(d), p0 = lineAt(d - 5), p1 = lineAt(d + 5);
        let ux = p1[0] - p0[0], uy = p1[1] - p0[1]; const len = Math.hypot(ux, uy) || 1;
        const nx = -uy / len, ny = ux / len, [Lc, Rc] = bankAt(d), off = c.off || [0, 0];
        return [0, 1].map(side => {
          const b = c.bank[k] && c.bank[k][side];
          if (!b) return null;
          const sg = side ? -1 : 1, was = c.lr[k][side], now = side ? Rc : Lc;
          const ex = p[0] + off[0] + sg * nx * was, ey = p[1] + off[1] + sg * ny * was;           // edge then
          const cx = p[0] + edit.off[0] + sg * nx * now, cy = p[1] + edit.off[1] + sg * ny * now;  // edge now
          const moved = Math.hypot(cx - ex, cy - ey) > BANK_STALE_M || d < edit.start - 5 || d > reachEnd() + 5;
          const u0 = b[1], u1 = b[1] + BANK_STRIP_M;
          return { d, deg: b[0], shoreOff: b[1], moved,
            inner: [ex + sg * nx * u0, ey + sg * ny * u0], outer: [ex + sg * nx * u1, ey + sg * ny * u1] };
        });
      });
      for (let k = 0; k < geo.length - 1; k++) {
        if (c.d[k + 1] - c.d[k] > 15) continue;
        [0, 1].forEach(side => {
          const g1 = geo[k][side], g2 = geo[k + 1][side];
          if (!g1 || !g2) return;
          const deg = (g1.deg + g2.deg) / 2, moved = g1.moved || g2.moved;
          stale.all++; if (moved) stale.n++;
          const cls = deg >= 30 ? "steep" : deg >= 10 ? "moderate" : "gentle";
          const quad = [g1.inner, g2.inner, g2.outer, g1.outer];
          const where = g1.shoreOff >= 0 ? `${Math.round(g1.shoreOff)} m outside` : `${Math.round(-g1.shoreOff)} m inside`;
          layers.push(L.polygon(quad.map(q => xyToLL(q[0], q[1])), moved
            ? { color: BANK_COLOR, weight: 1, dashArray: "3 3", fillColor: "#999", fillOpacity: 0.25, bubblingMouseEvents: false }
            : { stroke: false, fillColor: BANK_COLOR, fillOpacity: 0.1 + 0.7 * Math.min(deg / 40, 1), bubblingMouseEvents: false })
            .bindTooltip((moved ? "<b>Out of date:</b> the bank has been moved since this was computed – run fetch_dem.py again.<br>" : "")
              + `<b>${side ? "Right" : "Left"} bank ${Math.round(deg)}° (${cls})</b>, ${Math.round(g1.d - edit.start)} m below the release point.<br>
              Slope over the ${BANK_STRIP_M} m above the laser shoreline (${where} the bank). Ground model without trees.
              Steep banks often mean deep water nearby – an indicator, not a depth.`,
              { sticky: true, direction: "top", className: "bank-tip" }));
        });
      }
    }
    const st = $("rt-bank-status");
    if (st) st.innerHTML = stale.n ? `⚠ ${stale.n} of ${stale.all} bank-slope strips (grey) were computed for banks that have since been
      moved. Save, then run <code>python pipeline/fetch_dem.py</code> (with the Lantmäteriet login) and the screening again.` : "";
  }

  // Cross-sections: width label, click the centre to type a width, drag either bank end.
  const mpp = 40075016 * Math.cos(edit.o[0] * Math.PI / 180) / Math.pow(2, map.getZoom() + 8);
  const gap = S.length > 1 ? (S[S.length - 1].d - S[0].d) / (S.length - 1) : 1;
  const every = Math.max(1, Math.ceil(30 * mpp / gap));
  const bankHandles = gap / mpp >= 8;           // hide bank handles when they would sit on top of each other
  S.forEach((s, i) => {
    const key = Math.round(s.d), set = key in edit.over;
    const col = set ? ZONE_COLOR : "#ffffff";
    layers.push(L.polyline([xyToLL(...s.rgt), xyToLL(...s.lft)], { color: col, weight: 1.5, opacity: 0.9, interactive: false }));
    const m = L.circleMarker(s.cll, { radius: bankHandles ? 6 : 4, color: "#191919", weight: 1.5, fillColor: col, fillOpacity: 1,
      bubblingMouseEvents: false, className: bankHandles ? "mid-handle" : "" });
    const pf = profileAt(edit.ai, s.d);
    const label = `${Math.round(s.w)} m${pf ? ` · ${permille(pf.S)} ‰` : ""}${set ? " ✎" : ""}`;
    const hyd = pf ? `; water level ${pf.z.toFixed(2)} m (RH 2000), slope ${permille(pf.S)} ‰ (${permille(pf.S_range[0])}–${permille(pf.S_range[1])}${pf.S_local ? "" : ", reach value"}),
      Manning: depth ${pf.h95.toFixed(1)} m at Q95, velocity ${pf.v50.toFixed(2)} m/s at Q50${pf.bank && pf.bank.some(b => b !== null)
        ? `; banks ${pf.bank.map((b, k) => `${k ? "right" : "left"} ${b === null ? "–" : Math.round(b) + "°"}`).join(", ")}` : ""}` : "";
    const rel = Math.round(s.d - edit.start);
    if (edit.showWidths && (i % every === 0)) m.bindTooltip(label, { permanent: true, direction: "right", offset: [6, 0], className: "w-label" });
    else m.bindTooltip(`Width ${Math.round(s.w)} m, ${rel} m below the release point${hyd} – drag sideways to move the channel, click to type a width`);
    m.on("click", () => { if (!suppressClick) editWidth(s); });
    if (bankHandles) dragShape(m, (dx, dy, x, y) => {
      const t = (x - s.x) * s.nx + (y - s.y) * s.ny;      // new middle, measured from the SWORD line along the normal
      const [l, r] = edit.over[key] || bankAt(s.d), w = l + r;
      edit.over[key] = [r1(w / 2 + t), r1(w / 2 - t)];   // the channel may sit entirely beside the SWORD line
      scheduleRender();
    });
    layers.push(m);
    if (!bankHandles) return;
    [["L", s.lft], ["R", s.rgt]].forEach(([side, p]) => {
      const h = L.circleMarker(xyToLL(...p), { radius: 7, color: "#191919", weight: 2, fillColor: col, fillOpacity: 1,
        bubblingMouseEvents: false, className: "bank-handle" })
        .bindTooltip(`Drag to move the ${side === "L" ? "left" : "right"} bank (${Math.round(s.d - edit.start)} m below the release point)`);
      dragShape(h, (dx, dy, x, y) => {
        const t = (x - s.x) * s.nx + (y - s.y) * s.ny;      // signed distance from the centreline along the normal
        const [l, r] = edit.over[key] || bankAt(s.d);
        edit.over[key] = side === "L" ? [r1(Math.max(1 - r, t)), r] : [l, r1(Math.max(1 - l, -t))];   // width ≥ 1 m
        scheduleRender();
      });
      layers.push(h);
    });
  });
  // end of the channel: drag along the river to shorten or lengthen it (e.g. where two channels rejoin)
  const endM = L.circleMarker(S[S.length - 1].cll, { radius: 7, color: "#191919", weight: 2, fillColor: "#ffffff", fillOpacity: 1,
    bubblingMouseEvents: false, className: "mid-handle" })
    .bindTooltip(`End of ${edit.chs.length > 1 ? `channel ${edit.ai + 1}` : "the reach"} (${Math.round(reachEnd() - edit.start)} m) – drag along the river to change its length`);
  dragShape(endM, (dx, dy, x, y) => {
    const d = nearestAlongLine(x, y);
    const L0 = Math.max(50, Math.min(edit.reachLen, d - edit.start));
    edit.len = L0 >= edit.reachLen - 1 ? null : L0;
    scheduleRender();
  });
  layers.push(endM);

  // suggested 10 × 20 m zones: per channel the fastest cross-section (Manning with Lantmäteriet's
  // local slope), or the narrowest one when there is no profile (narrow = usually deepest and fastest)
  const sugg = suggestedZones();
  sugg.forEach(z => {
    const corners = zoneCornersXY(z);
    const r = L.polygon(corners.map(c => xyToLL(c[0], c[1])), { color: ZONE_COLOR, weight: 2, dashArray: "4 3", fillColor: ZONE_COLOR,
      fillOpacity: 0.35, bubblingMouseEvents: false })
      .bindTooltip(z.p
        ? `Suggested zone${edit.chs.length > 1 ? `, channel ${z.ch + 1}` : ""}: ${Math.round(z.w)} m wide, slope ${permille(z.p.S)} ‰,
          ${Math.round(z.d - edit.chs[z.ch].start)} m below its start – the fastest cross-section by Manning with its own
          width and slope (depth ${z.p.h95.toFixed(1)} m at Q95, ${z.p.v50.toFixed(2)} m/s at Q50). Click to use it as the zone, right-click to rule this place out (rocks, a weir…).`
        : `Suggested zone${edit.chs.length > 1 ? `, channel ${z.ch + 1}` : ""}: narrowest point, ${Math.round(z.w)} m wide,
        ${Math.round(z.d - edit.chs[z.ch].start)} m below its start – usually the deepest and fastest water. Click to use it as the zone, right-click to rule this place out (rocks, a weir…).`, { sticky: true });
    r.on("click", () => { if (suppressClick) return; edit.zone = { c: z.c.slice(), angle: z.angle }; edit.align = false; renderEdit(); });
    r.on("contextmenu", e => { L.DomEvent.preventDefault(e.originalEvent); ruleOut(z); });
    layers.push(r);
  });
  // places ruled out for the zone: a grey cross, click to allow the place again
  (edit.excl || []).forEach(([c, d], k) => {
    if (c - 1 >= edit.chs.length) return;
    const ll = withChannel(c - 1, () => { const [x, y] = lineAt(d); return xyToLL(x + edit.off[0], y + edit.off[1]); });
    layers.push(L.marker(ll, { icon: L.divIcon({ className: "zone-excl", html: "✕", iconSize: [20, 20] }), bubblingMouseEvents: false })
      .bindTooltip(`Ruled out for the zone (${ZONE_EXCL_M} m up and down the river): click to allow it again`, { sticky: true })
      .on("click", () => { edit.excl.splice(k, 1); renderEdit(); }));
  });

  // 10 × 20 m zone
  let zoneText = "";
  if (edit.zone) {
    const z = edit.zone, [zx, zy] = llToXY(z.c[0], z.c[1]);
    const near = nearestOnLine(S.map(s => ({ d: s.d, x: s.cx, y: s.cy })), zx, zy);
    if (edit.align && near) z.angle = near.angle;
    const corners = zoneCornersXY(z);
    const inside = allPolys.some(pXY => corners.every(c => insidePoly(c, pXY)));
    const rect = L.polygon(corners.map(c => xyToLL(c[0], c[1])),
      { color: "#191919", weight: 1.5, fillColor: ZONE_COLOR, fillOpacity: 0.6, bubblingMouseEvents: false, className: "drag-shape" })
      .bindTooltip("10 × 20 m zone – drag to move", { sticky: true });
    dragShape(rect, (dx, dy) => {
      const [x, y] = llToXY(z.c[0], z.c[1]); z.c = xyToLL(x + dx, y + dy); scheduleRender();
    });
    layers.push(rect);
    // rotate handle: a dot beyond the zone's short end, drag it around the centre
    const rr = z.angle * Math.PI / 180, reach = ZONE_LEN / 2 + 6;
    const rot = L.circleMarker(xyToLL(zx + reach * Math.cos(rr), zy + reach * Math.sin(rr)),
      { radius: 7, color: "#191919", weight: 1.5, fillColor: "#ffffff", fillOpacity: 1, bubblingMouseEvents: false, className: "mid-handle" })
      .bindTooltip("Drag to rotate the zone");
    layers.push(L.polyline([xyToLL(zx + ZONE_LEN / 2 * Math.cos(rr), zy + ZONE_LEN / 2 * Math.sin(rr)), rot.getLatLng()],
      { color: "#191919", weight: 1.5, interactive: false }));
    dragShape(rot, (dx, dy, x, y) => {
      const [cx, cy] = llToXY(z.c[0], z.c[1]);
      edit.align = false; const al = document.getElementById("rt-align"); if (al) al.checked = false;
      z.angle = Math.atan2(y - cy, x - cx) * 180 / Math.PI;
      scheduleRender();
    });
    layers.push(rot);
    zoneText = `<b>Zone:</b> ${fmt(near.d - edit.start, 0)} m below the release point, ${fmt(near.dist, 0)} m from the centreline,
      channel width there ${fmt(widthAt(near.d), 0)} m – ${inside ? (edit.chs.length > 1 ? "fully inside a channel ✓" : "fully inside the yellow area ✓") : "<b>partly outside</b> the channel ✕"}.
      Depth and velocity in the zone still need echo sounder and ADCP.`;
    if (!edit.draggingZone) { edit.zoneHandle.setLatLng(z.c); if (!map.hasLayer(edit.zoneHandle)) edit.zoneHandle.addTo(map); }
    const ang = document.getElementById("rt-angle");
    if (ang) ang.value = Math.round(((z.angle % 180) + 180) % 180);
  } else if (map.hasLayer(edit.zoneHandle)) map.removeLayer(edit.zoneHandle);

  editLayer = L.layerGroup(layers).addTo(map);
  if (!edit.draggingHandle) edit.handle.setLatLng(S[0].cll);
  updatePanel(S, zoneText);
  saveDraft();
}

function updatePanel(S, zoneText) {
  const $ = id => document.getElementById(id);
  if (!$("rt-status")) return;
  const med = medianWidth();
  const moved = Math.hypot(edit.off[0], edit.off[1]);
  const meds = edit.chs.map((c, i) => withChannel(i, medianWidth));
  const shares = edit.chs.map(c => c.share).filter(v => v != null && v !== "");
  const multi = edit.chs.length > 1 ? `<br>Channels: ${meds.map((m, i) => `${i + 1}: ${fmt(m, 0)} m${edit.chs[i].share != null && edit.chs[i].share !== "" ? ` (${edit.chs[i].share} % of the flow)` : ""}`).join(", ")}.
    ${shares.length ? "Each channel is assessed with its share of the flow (channels left on auto split the rest); the best channel counts." :
      `Same water level in all channels → channels side by side are added per cross-section: median ${fmt(combinedMedianWidth(), 0)} m (land between excluded).`}` : "";
  $("rt-status").innerHTML = `${edit.chs.length > 1 ? `<b>Channel ${edit.ai + 1}:</b> ` : ""}${S.length} measurements, median width <b>${fmt(med, 0)} m</b>
    (SWORD at its outlet: ${fmt(edit.site.B_sword ?? edit.site.B, 0)} m).${multi}<br>
    Release point: ${Math.abs(edit.start) >= 1 ? `<b>${fmt(Math.abs(edit.start), 0)} m ${edit.start > 0 ? "downstream" : "upstream"}</b> of the SWORD outlet along the river` : "at the SWORD outlet"}${moved >= 1 ? `, shifted ${fmt(moved, 0)} m sideways` : ""}.
    ${Object.keys(edit.over).length} bank position(s) set.`;
  $("rt-zone-status").innerHTML = zoneText;
  $("rt-zone").textContent = `${edit.zone ? "Remove" : "Place"} 10 × 20 m zone`;
  $("rt-excl").disabled = !suggestedZones().length;
  $("rt-zone-ctl").hidden = !edit.zone;

  const dirty = !sameRecord(edit, edit.saved);
  const rec = SAVED[edit.site.id];
  const pending = rec && rec.at && rec.at !== edit.site.edited_at;
  $("rt-save").disabled = !dirty || edit.saving;
  $("rt-undo").disabled = !dirty;
  $("rt-save-status").innerHTML = edit.saveMsg || (dirty
    ? "<b>Unsaved changes</b> (kept in this browser until you save)."
    : rec ? `Saved for everyone${rec.by ? ` by ${esc(rec.by)}` : ""}${rec.at ? `, ${rec.at.slice(0, 16).replace("T", " ")} UTC` : ""}.
        ${pending ? " The screening is being recomputed on GitHub – reload in a couple of minutes to see the new results." : ""}`
      : "No edits for this plant.");
}
const esc = t => String(t).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function editWidth(s) {
  const key = Math.round(s.d), set = key in edit.over;
  const pop = L.popup().setLatLng(s.ll).setContent(
    `<b>Width at ${key} m downstream</b><br>
     <input type="number" min="1" step="1" value="${Math.round(s.w)}" style="width:80px"> m
     <button class="close" data-a="save" style="float:none">Set</button>
     ${set ? `<button class="close" data-a="clear" style="float:none">Use SWORD</button>` : ""}
     <div class="sub">Or drag the dots at the ends of the cross-section onto the banks.</div>`).openOn(map);
  setTimeout(() => {
    const el = pop.getElement(); if (!el) return;
    const inp = el.querySelector("input"); inp.focus(); inp.select();
    const save = () => {
      const v = Number(inp.value);
      if (v > 0) { const c = (s.L - s.R) / 2; edit.over[key] = [r1(v / 2 + c), r1(v / 2 - c)]; map.closePopup(); renderEdit(); }
    };
    el.querySelector("[data-a=save]").onclick = save;
    inp.onkeydown = e => { if (e.key === "Enter") save(); };
    const c = el.querySelector("[data-a=clear]");
    if (c) c.onclick = () => { delete edit.over[key]; map.closePopup(); renderEdit(); };
  });
}

function placeZone() {
  const S = samples(), d = S[0].d + Math.min(100, (S[S.length - 1].d - S[0].d) / 2);
  let i = 1;
  while (i < S.length - 1 && S[i].d < d) i++;
  const a = S[i - 1], b = S[i], t = (d - a.d) / ((b.d - a.d) || 1);
  edit.zone = { c: xyToLL(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t), angle: 0 };
  map.setView(edit.zone.c, Math.max(map.getZoom(), 18));
  renderEdit();
}

// ---- saving to GitHub (docs/data/edits.json); each person uses their own token, kept in this browser only
const b64enc = s => btoa(unescape(encodeURIComponent(s)));
const b64dec = s => decodeURIComponent(escape(atob(s.replace(/\n/g, ""))));
const ghHeaders = token => ({ Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" });

async function ghLogin(token) {
  const u = await fetch("https://api.github.com/user", { headers: ghHeaders(token) });
  if (!u.ok) throw new Error(u.status === 401 ? "GitHub did not accept the token." : `GitHub answered ${u.status}.`);
  const login = (await u.json()).login;
  const r = await fetch(`https://api.github.com/repos/${REPO}`, { headers: ghHeaders(token) });
  const perm = r.ok ? (await r.json()).permissions : null;
  if (!perm || !perm.push) throw new Error(`${login} does not have write access to ${REPO} with this token.`);
  return login;
}

async function ghSaveRecord(siteId, rec, message) {
  const token = localStorage.getItem("gh_token");
  const api = `https://api.github.com/repos/${REPO}/contents/${EDITS_PATH}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const g = await fetch(`${api}?ref=main&t=${Date.now()}`, { headers: ghHeaders(token), cache: "no-store" });
    let sha, all = {};
    if (g.ok) { const j = await g.json(); sha = j.sha; all = JSON.parse(b64dec(j.content) || "{}"); }
    else if (g.status !== 404) throw new Error(`GitHub answered ${g.status} when reading the edits.`);
    if (rec) all[siteId] = rec; else delete all[siteId];
    const body = { message, branch: "main", content: b64enc(JSON.stringify(all, null, 1) + "\n") };
    if (sha) body.sha = sha;
    const p = await fetch(api, { method: "PUT", headers: ghHeaders(token), body: JSON.stringify(body) });
    if (p.ok) return all;
    if (p.status === 409 || p.status === 422) continue;          // someone saved at the same time: read again
    if (p.status === 401 || p.status === 403) { localStorage.removeItem("gh_token"); throw new Error("GitHub refused the token – add it again."); }
    throw new Error(`GitHub answered ${p.status}: ${(await p.json().catch(() => ({}))).message || ""}`);
  }
  throw new Error("Could not save – others were saving at the same time. Try again.");
}

async function saveForEveryone() {
  if (!localStorage.getItem("gh_token")) { document.getElementById("rt-token-box").hidden = false; return; }
  const site = edit.site, rec = recordOf(edit), e = edit;
  const empty = !Object.keys(rec).length;
  if (!empty) { rec.by = localStorage.getItem("gh_login") || ""; rec.at = new Date().toISOString().slice(0, 19) + "Z"; }
  e.saving = true; e.saveMsg = "Saving to GitHub …"; renderEdit();
  try {
    SAVED = await ghSaveRecord(site.id, empty ? null : rec,
      `Website edit: ${site.name} (${site.jrc_id})${empty ? " reset to SWORD" : ""}`);
    if (edit !== e) return;
    e.saved = stateFromRecord(baseRecord(site.id));
    e.saveMsg = `<b>Saved for everyone.</b> GitHub is rerunning the screening – the new class and ranking show up after a reload in about 2 minutes.`;
  } catch (err) {
    if (edit !== e) return;
    e.saveMsg = `<b>Not saved:</b> ${esc(err.message)}`;
    if (!localStorage.getItem("gh_token")) document.getElementById("rt-token-box").hidden = false;
  }
  e.saving = false;
  renderEdit();
  setTimeout(() => { if (edit === e) { e.saveMsg = ""; renderEdit(); } }, 15000);
}

function buildTools() {
  // the panel sits in the side column under "Remaining after each step"
  {
    const d = document.getElementById("reach-tools");
    d.hidden = false;
    const opt = v => `<option value="${v}"${edit.spacing === v ? " selected" : ""}>${v ? v + " m" : "SWORD nodes (~200 m)"}</option>`;
    const login = localStorage.getItem("gh_login");
    d.innerHTML = `<h2>Reach tools – ${esc(edit.site.name)}</h2><div class="rt-body">
      <label>Measurement every <select id="rt-spacing">${[0, 100, 50, 30, 25, 10].map(opt).join("")}</select></label>
      <label><input type="checkbox" id="rt-widths"${edit.showWidths ? " checked" : ""}> Show width at each measurement</label>
      ${hasBanks()
        ? `<label><input type="checkbox" id="rt-banks"${edit.showBanks ? " checked" : ""}> Show bank slope (red, the 10 m above the laser shoreline)</label><div id="rt-bank-status" class="sub"></div>` : ""}
      <div class="sub"><b>✥ = release point:</b> drag it along the river to where the water leaves the plant (e.g. the tunnel mouth).
        Drag the yellow area to shift it sideways. Drag the end dots of a cross-section to move one bank, the middle dot to move the
        whole channel sideways; click the middle dot to type a width.</div>
      <div id="rt-status" class="sub"></div>
      <div class="rt-row" id="rt-channels"></div>
      <label id="rt-share-row" hidden>Share of the flow in this channel
        <input type="number" id="rt-share" min="0" max="100" step="5" placeholder="auto" style="width:64px"> %</label>
      <hr>
      <div class="rt-row"><button class="close" id="rt-osm" title="Find every water channel along the reach in OpenStreetMap (the Map layer) and fit their banks">Detect channels from map (OSM)</button></div>
      <div id="rt-osm-msg" class="sub"></div>
      <div class="rt-row"><button class="close" id="rt-zone">Place 10 × 20 m zone</button>
        <button class="close" id="rt-excl" title="The suggested zone sits on rocks, a weir or other water that is not right: rule the place out and the next best is suggested">Rule out suggested zone</button></div>
      <div id="rt-zone-ctl" hidden>
        <label><input type="checkbox" id="rt-align"${edit.align ? " checked" : ""}> Align with the flow</label>
        <label>Rotation <input type="range" id="rt-angle" min="0" max="179" step="1"></label>
      </div>
      <div id="rt-zone-status" class="sub"></div>
      <hr>
      <details id="rt-pset-box"${edit.pset.p !== null ? " open" : ""}><summary>Set P(suitable) by hand</summary>
        <div class="sub">Overrides the screening for this plant, e.g. 0 where the outlet is a submerged tunnel with no open
          channel. Leave empty to use the computed value.</div>
        <label>P(suitable) <input type="number" id="rt-pset" min="0" max="1" step="0.05" placeholder="computed" style="width:80px"></label>
        <label>Reason <input type="text" id="rt-pset-note" placeholder="why" style="flex:1"></label>
      </details>
      <hr>
      <div id="rt-save-status" class="sub"></div>
      <div class="rt-row">
        <button class="close primary" id="rt-save">Save for everyone</button>
        <button class="close" id="rt-undo">Undo changes</button>
        <button class="close" id="rt-reset">Reset to SWORD</button>
      </div>
      <div id="rt-token-box" class="sub" hidden>
        Saving needs write access to the GitHub repository. Create a
        <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">fine-grained token</a>
        (repository: kraftverk-screening, permission Contents: read and write) and paste it here once.
        It is kept only in this browser.
        <div class="rt-row"><input type="password" id="rt-token" placeholder="github_pat_…" autocomplete="off">
        <button class="close" id="rt-token-ok">Use token</button></div>
        <div id="rt-token-msg"></div>
      </div>
      <div class="sub" id="rt-login">${login ? `Saving as ${esc(login)}, <a href="#" id="rt-logout">forget token</a>` : ""}</div>
    </div>`;
    const $ = id => d.querySelector("#" + id);
    $("rt-spacing").onchange = e => { edit.spacing = Number(e.target.value); renderEdit(); };
    $("rt-widths").onchange = e => { edit.showWidths = e.target.checked; renderEdit(); };
    if ($("rt-banks")) $("rt-banks").onchange = e => { edit.showBanks = e.target.checked; saveDraft(); renderEdit(); };
    $("rt-osm").onclick = () => autoChannels(false);
    $("rt-zone").onclick = () => { if (edit.zone) { edit.zone = null; renderEdit(); } else placeZone(); };
    $("rt-excl").onclick = () => { const z = suggestedZones().find(x => x.ch === edit.ai) || suggestedZones()[0]; if (z) ruleOut(z); };
    $("rt-align").onchange = e => { edit.align = e.target.checked; renderEdit(); };
    $("rt-angle").oninput = e => {
      if (!edit.zone) return;
      edit.align = false; $("rt-align").checked = false; edit.zone.angle = Number(e.target.value); scheduleRender();
    };
    $("rt-share").oninput = e => { edit.share = e.target.value === "" ? null : Math.max(0, Math.min(100, Number(e.target.value))); scheduleRender(); };
    $("rt-save").onclick = saveForEveryone;
    $("rt-pset").value = edit.pset.p ?? "";
    $("rt-pset-note").value = edit.pset.note || "";
    $("rt-pset").oninput = e => { edit.pset.p = e.target.value === "" ? null : Math.max(0, Math.min(1, Number(e.target.value))); scheduleRender(); };
    $("rt-pset-note").oninput = e => { edit.pset.note = e.target.value; scheduleRender(); };
    $("rt-undo").onclick = () => { Object.assign(edit, stateFromRecord(recordOf(edit.saved))); edit.ai = 0; buildChannelRow(); $("rt-pset").value = edit.pset.p ?? ""; $("rt-pset-note").value = edit.pset.note || ""; renderEdit(); };
    $("rt-reset").onclick = () => { edit.chs = [channelState({})]; edit.ai = 0; edit.zone = null; edit.excl = []; edit.pset = { p: null, note: "" }; buildChannelRow(); $("rt-pset").value = edit.pset.p ?? ""; $("rt-pset-note").value = edit.pset.note || ""; renderEdit(); };
    $("rt-token-ok").onclick = async () => {
      const t = $("rt-token").value.trim();
      if (!t) return;
      $("rt-token-msg").textContent = "Checking …";
      try {
        const login = await ghLogin(t);
        localStorage.setItem("gh_token", t); localStorage.setItem("gh_login", login);
        $("rt-token").value = ""; $("rt-token-box").hidden = true;
        $("rt-login").innerHTML = `Saving as ${esc(login)}`;
        saveForEveryone();
      } catch (err) { $("rt-token-msg").textContent = err.message; }
    };
    d.addEventListener("click", ev => {
      if (ev.target.id !== "rt-logout") return;
      ev.preventDefault();
      localStorage.removeItem("gh_token"); localStorage.removeItem("gh_login");
      $("rt-login").textContent = "Token removed from this browser.";
    });
  }
  buildChannelRow();
}

function buildChannelRow() {
  const row = document.getElementById("rt-channels");
  if (!row) return;
  const n = edit.chs.length;
  row.innerHTML = (n > 1 ? edit.chs.map((c, i) => `<button class="close${i === edit.ai ? " primary" : ""}" data-ch="${i}">Channel ${i + 1}</button>`).join("") : "")
    + `<button class="close" data-ch="add" title="Another water surface, e.g. the old riverbed beside the tailrace">+ Add channel</button>`
    + (n > 1 ? `<button class="close" data-ch="del">Remove channel ${edit.ai + 1}</button>` : "");
  row.querySelectorAll("button").forEach(b => b.onclick = () => {
    const v = b.dataset.ch;
    if (v === "add") addChannel();
    else if (v === "del") { edit.chs.splice(edit.ai, 1); edit.ai = Math.max(0, edit.ai - 1); }
    else edit.ai = Number(v);
    buildChannelRow(); renderEdit();
  });
  const shareRow = document.getElementById("rt-share-row");
  shareRow.hidden = n < 2;
  document.getElementById("rt-share").value = edit.share ?? "";
}

function startEdit(s, g) {
  const o = [g.window[0][0], g.window[0][1]], kx = KY * Math.cos(o[0] * Math.PI / 180);
  const view = (() => { try { return JSON.parse(localStorage.getItem("reach:view2") || "{}"); } catch (e) { return {}; } })();
  const saved = stateFromRecord(baseRecord(s.id));
  let draft = null;
  try { draft = JSON.parse(localStorage.getItem("draft:" + s.id) || "null"); } catch (e) { /* ignore */ }
  edit = { site: s, o, kx, saved, ...stateFromRecord(draft || baseRecord(s.id)), ai: 0,
    spacing: view.spacing ?? 30, showWidths: view.showWidths ?? true, showBanks: view.showBanks ?? true, align: true, saveMsg: "" };
  bindActiveChannel(edit);
  // the whole SWORD line: upstream part, the 1 km reach and 3 km further down (same as screening.py)
  const fore = g.fore && g.fore.length ? g.fore : [g.window[0]];
  const line = [...fore.slice(0, -1), ...g.window, ...(g.next || [])];
  const i0 = fore.length - 1;
  edit.xy = line.map(p => llToXY(p[0], p[1]));
  edit.W = line.map(p => p[2] || 0);
  edit.D = [0];
  for (let i = 1; i < edit.xy.length; i++)
    edit.D.push(edit.D[i - 1] + Math.hypot(edit.xy[i][0] - edit.xy[i - 1][0], edit.xy[i][1] - edit.xy[i - 1][1]));
  const d0 = edit.D[i0];
  edit.D = edit.D.map(d => d - d0);
  edit.reachLen = edit.D[i0 + g.window.length - 1];
  if (edit.zone) edit.align = false;

  const handleIcon = cls => L.divIcon({ className: "drag-handle " + cls, html: cls === "zone" ? "" : "✥", iconSize: [22, 22] });
  const endDrag = () => { suppressClick = true; setTimeout(() => { suppressClick = false; }, 60); };
  edit.handle = L.marker(o, { draggable: true, icon: handleIcon("reach"), zIndexOffset: 1000 })
    .bindTooltip("Release point – drag along the river to where the water leaves the plant").addTo(map);
  edit.handle.on("dragstart", () => { edit.draggingHandle = true; });
  edit.handle.on("drag", e => {
    const p = e.target.getLatLng(), [x, y] = llToXY(p.lat, p.lng);
    edit.start = Math.max(edit.D[0], Math.min(edit.D[edit.D.length - 1] - 100, nearestAlongLine(x, y)));
    scheduleRender();
  });
  edit.handle.on("dragend", () => { edit.draggingHandle = false; endDrag(); scheduleRender(); });

  edit.zoneHandle = L.marker(o, { draggable: true, icon: handleIcon("zone"), zIndexOffset: 1000 })
    .bindTooltip("Drag the 10 × 20 m zone");
  edit.zoneHandle.on("dragstart", () => { edit.draggingZone = true; });
  edit.zoneHandle.on("drag", e => { const p = e.target.getLatLng(); edit.zone.c = [p.lat, p.lng]; scheduleRender(); });
  edit.zoneHandle.on("dragend", () => { edit.draggingZone = false; endDrag(); });

  edit.onZoom = () => renderEdit();
  map.on("zoomend", edit.onZoom);
  buildTools();
  renderEdit();
  if (!SAVED[s.id] && AUTO[s.id]) { const m = document.getElementById("rt-osm-msg");
    if (m) m.textContent = `Channels found automatically in OpenStreetMap (${AUTO[s.id].auto}). Check them on the satellite image.`; }
}

function drawReach(s) {
  clearReach();
  const g = GEOM[s.id];
  if (!g) return;
  const warn = resolve("var(--warn)");
  const ll = p => [p[0], p[1]];
  const layers = [];
  if (g.next.length) layers.push(L.polyline([ll(g.window[g.window.length - 1]), ...g.next.map(ll)],
    { color: "#ffffff", weight: 2, dashArray: "2 6", opacity: 0.9 }).bindTooltip("SWORD centreline further downstream (3 km)"));
  if (g.fore.length > 1) layers.push(L.polyline(g.fore.map(ll), { color: "#ffffff", weight: 2, dashArray: "8 6" })
    .bindTooltip("SWORD centreline from the plant to the SWORD outlet"));
  layers.push(L.circleMarker(g.jrc, { radius: 6, color: "#ffffff", weight: 2, fillOpacity: 0 })
    .bindTooltip("JRC coordinate (station/dam)"));
  layers.push(L.circleMarker(ll(g.window[0]), { radius: 7, color: "#191919", weight: 2, fillColor: warn, fillOpacity: 1 })
    .bindTooltip(`<b>${s.name}</b> – outlet according to SWORD (fixed)`));
  reachLayer = L.layerGroup(layers).addTo(map);
  reachLegend = L.control({ position: "bottomright" });
  reachLegend.onAdd = () => {
    const d = L.DomUtil.create("div", "legend reach-legend");
    d.innerHTML = `<details><summary><b>${s.name}</b> – legend</summary>
      <div><span class="dot" style="background:#191919;border:2px solid ${warn};color:${warn}">✥</span>Release point (drag along the river)</div>
      <div><span class="sw" style="background:${warn}"></span>Assessed reach below the release point</div>
      <div><span class="dot" style="background:${warn};border-color:#191919"></span>Outlet according to SWORD (fixed)</div>
      <div><span class="ln solid"></span>Cross-section: drag the end dots onto the banks, the middle dot sideways</div>
      <div><span class="sw" style="background:${ZONE_COLOR}"></span>Bank set by hand / 10 × 20 m zone</div>
      <div><span class="sw" style="background:linear-gradient(90deg, rgba(224,32,27,0.15), rgba(224,32,27,0.8))"></span>Bank slope over the 10 m above the laser shoreline: light gentle (&lt; 10°) – dark steep (≥ 30°); grey dashed: banks moved since</div>
      <div><span class="ln"></span>Past the dam to the outlet</div>
      <div><span class="ln dot"></span>Further downstream</div>
      <div><span class="dot out" style="border-color:#fff"></span>JRC coordinate</div>
      <div class="sub">Outlet: ${s.outlet_source || "–"}.${s.sword_unreliable === "1" ? " SWORD marks this reach as unreliable." : ""}
      ${s.edited_by ? `Last edited by ${esc(s.edited_by)}.` : ""}</div></details>`;
    return d;
  };
  reachLegend.addTo(map);
  // shown above "How to read the map", not among the zoom controls where it floated mid-map
  $("reach-slot").appendChild(reachLegend.getContainer());
  if (!map.hasLayer(baseLayers["Satellite"])) {
    map.removeLayer(baseLayers["Map"]);
    map.addLayer(baseLayers["Satellite"]);
  }
  map.fitBounds(L.latLngBounds([...g.fore.map(ll), ...g.window.map(ll), g.jrc]).pad(0.3), { maxZoom: 16 });
  startEdit(s, g);
  buildCrumb();
}

// ============================================================ chrome, modals, a11y
// Focus management for the two dialogs: the focus is moved in, trapped while they are open,
// Esc closes, and the element that opened the dialog gets the focus back (WCAG 2.4.3 / 2.1.2).
let modalReturn = null;
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function openModal(overlayId, firstFocus) {
  const ov = $(overlayId);
  if (!ov.hidden) { if (firstFocus) firstFocus.focus(); return; }
  modalReturn = document.activeElement;
  ov.hidden = false;
  document.body.style.overflow = "hidden";
  (firstFocus || ov.querySelector(FOCUSABLE)).focus();
}

function closeModal(overlayId) {
  const ov = $(overlayId);
  if (ov.hidden) return;
  ov.hidden = true;
  document.body.style.overflow = "";
  if (modalReturn && document.contains(modalReturn)) modalReturn.focus();
  modalReturn = null;
}

function trapFocus(e, overlayId) {
  const ov = $(overlayId);
  if (ov.hidden || e.key !== "Tab") return;
  const items = [...ov.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// drawReach swaps the base layer itself; this keeps the segmented control telling the truth.
function syncViewSwitch(view) {
  document.querySelectorAll("#view-switch button").forEach(b =>
    b.setAttribute("aria-checked", String(b.dataset.view === view)));
}

// Back out of the 1 km reach to the whole river, keeping the plant selected in the panel.
function zoomOut() {
  clearReach();
  syncViewSwitch("map");
  if (baseLayers) {
    if (!map.hasLayer(baseLayers["Map"])) map.addLayer(baseLayers["Map"]);
    if (map.hasLayer(baseLayers["Satellite"])) map.removeLayer(baseLayers["Satellite"]);
  }
  const s = DATA.sites.find(x => x.id === selected);
  setEditing(false);
  fitRiver(s ? s.river : river);
  // the button that had the focus is gone, so hand it to the first crumb
  const first = $("crumb").querySelector("button");
  if (first) first.focus();
  announce(s ? `River view: ${s.river}.` : "Back to the whole map.");
}

function setView(view) {
  syncViewSwitch(view);
  if (view !== "sat" && reachLayer) clearReach();
  $("list-view").hidden = view !== "list";
  document.body.classList.toggle("view-list", view === "list");
  if (view === "list") {
    // focus() on its own scrolls the table into view and hides the heading, search and tabs
    // above it, so the scroll position is kept at the top deliberately.
    $("list-view").scrollTop = 0;
    $("list-panel").focus({ preventScroll: true });
    announce(`List view. ${$("table").querySelectorAll("tbody tr[data-id]").length} plants.`);
    return;
  }
  if (baseLayers) {
    const want = view === "sat" ? "Satellite" : "Map";
    Object.entries(baseLayers).forEach(([k, l]) => {
      if (k === want && !map.hasLayer(l)) map.addLayer(l);
      if (k !== want && map.hasLayer(l)) map.removeLayer(l);
    });
  }
  map.invalidateSize();
  announce(view === "sat" ? "Satellite view." : "Map view.");
}

function buildCrumb() {
  const s = selected && DATA.sites.find(x => x.id === selected);
  const parts = [`<button type="button" class="btn btn-quiet" data-crumb="sweden">Sweden (${DATA.sites.length})</button>`];
  if (view !== "sweden") {
    parts.push(`<span class="sep" aria-hidden="true">›</span><button type="button" class="btn btn-quiet" data-crumb="river">${esc(river)} (${uncertainOn(river).length})</button>`);
    if (s) parts.push(`<span class="sep" aria-hidden="true">›</span><span aria-current="page">${esc(s.name)}</span>`);
  }
  if (s && reachLayer) parts.push(`<button type="button" class="btn btn-quiet" data-crumb="out">&larr; Back to river view</button>`);
  $("crumb").innerHTML = parts.join("");
  // zoomed into a reach: the plant name labels and the step pill would sit on top of it
  $("shell").classList.toggle("reach-open", !!reachLayer);
  const on = (k, fn) => { const b = $("crumb").querySelector(`[data-crumb=${k}]`); if (b) b.onclick = fn; };
  on("sweden", goSweden);
  on("river", () => showRiver(river));
  on("out", zoomOut);
}

function wireChrome() {
  $("edit-done").onclick = () => { setEditing(false); const b = $("sum-edit"); if (b) b.focus(); };
  document.querySelectorAll("#view-switch button").forEach(b => {
    b.onclick = () => setView(b.dataset.view);
    b.onkeydown = e => {
      const all = [...document.querySelectorAll("#view-switch button")];
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const nx = all[(all.indexOf(b) + d + all.length) % all.length];
      nx.focus(); nx.click();
    };
  });

  $("panel-hide").onclick = () => {
    $("shell").classList.add("panel-hidden");
    $("panel-show").hidden = false;
    $("panel-show").focus();
    map.invalidateSize();
  };
  $("panel-show").onclick = () => {
    $("shell").classList.remove("panel-hidden");
    $("panel-show").hidden = true;
    $("panel-hide").focus();
    map.invalidateSize();
  };

  $("fs-close").onclick = closeFactsheet;
  $("fs-prev").onclick = () => stepPlant(-1);
  $("fs-next").onclick = () => stepPlant(1);
  $("open-method").onclick = () => openModal("method-overlay", $("method-close"));
  $("method-close").onclick = () => closeModal("method-overlay");

  // Clicking the dim area closes the dialog, as the pointer equivalent of Esc.
  ["factsheet-overlay", "method-overlay"].forEach(id =>
    $(id).addEventListener("mousedown", e => { if (e.target === $(id)) closeModal(id); }));

  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      if (!$("factsheet-overlay").hidden) return closeModal("factsheet-overlay");
      if (!$("method-overlay").hidden) return closeModal("method-overlay");
      if (!$("share-menu").hidden) return toggleShare(false);
    }
    trapFocus(e, "factsheet-overlay");
    trapFocus(e, "method-overlay");
  });

  wireMethodTabs();
  wireShare();
  $("list-search").addEventListener("input", buildTable);
  window.addEventListener("popstate", restoreFromUrl);
}

function stepPlant(d) {
  const list = DATA.sites.filter(isUncertain);
  const i = list.findIndex(s => s.id === selected);
  const nx = list[((i < 0 ? 0 : i) + d + list.length) % list.length];
  if (nx) { showSummary(nx.id); showFactsheet(nx.id, { keepOpen: true }); }
}

function wireMethodTabs() {
  const tabs = [...document.querySelectorAll('#method-overlay [role="tab"]')];
  const select = t => {
    tabs.forEach(x => {
      const on = x === t;
      x.setAttribute("aria-selected", String(on));
      x.tabIndex = on ? 0 : -1;
      $(x.getAttribute("aria-controls")).hidden = !on;
    });
    t.focus();
  };
  tabs.forEach((t, i) => {
    t.onclick = () => select(t);
    t.onkeydown = e => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      select(tabs[(i + d + tabs.length) % tabs.length]);
    };
  });
}

function toggleShare(open) {
  const want = open === undefined ? $("share-menu").hidden : open;
  $("share-menu").hidden = !want;
  $("open-share").setAttribute("aria-expanded", String(want));
  if (want) $("share-menu").querySelector("button").focus();
  else $("open-share").focus();
}

function wireShare() {
  $("open-share").setAttribute("aria-controls", "share-menu");
  $("open-share").onclick = () => toggleShare();
  $("share-menu").querySelectorAll("[data-share]").forEach(b => b.onclick = () => {
    const kind = b.dataset.share;
    toggleShare(false); // closed first, so it is not on the printed page
    if (kind === "csv") downloadPlanCsv();
    else if (kind === "email") {
      // opens the person's own mail program; nothing is sent from the page
      const subject = "Measurement plan: " + CAMPAIGN_RIVER;
      const body = [$("answer-head").textContent, "", "Open the plan: " + location.href].join(String.fromCharCode(10));
      location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    } else window.print();
  });
  // a dropdown closes when you click elsewhere, or press Escape
  document.addEventListener("click", e => {
    if (!$("share-menu").hidden && !e.target.closest(".share-wrap")) {
      $("share-menu").hidden = true;
      $("open-share").setAttribute("aria-expanded", "false");
    }
  });
  document.querySelector(".share-wrap").addEventListener("keydown", e => {
    if (e.key === "Escape" && !$("share-menu").hidden) { e.stopPropagation(); toggleShare(false); }
  });
}

// The field team needs coordinates and what to do at each point, not a screenshot.
function downloadPlanCsv() {
  const head = ["plant", "jrc_id", "river", "capacity_mw", "lat", "lon", "class",
                "p_suitable", "next_measurement", "why", "data_date"];
  const q = v => `"${String(v === null || v === undefined ? "" : v).replace(/"/g, '""')}"`;
  const rows = DATA.sites.filter(s => s.next_measurement && !isGone(s)).map(s => {
    const n = s.next_measurement;
    return [s.name, s.jrc_id, s.river, s.capacity_mw, s.lat, s.lon, s.class,
            s.mc.P_suitable, n.measurement, n.why, DATA.generated].map(q).join(",");
  });
  const blob = new Blob(["\uFEFF" + head.join(",") + "\n" + rows.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "alv-measurement-plan.csv";
  a.click();
  URL.revokeObjectURL(a.href);
  announce(`CSV with ${rows.length} plants downloaded.`);
}

// ---- shareable state: every screen can be opened straight from a link, for the demo and for the team
function syncUrl() {
  const p = new URLSearchParams();
  if (currentStep !== 6) p.set("step", currentStep);
  if (selected) p.set("sel", selected);
  const url = location.pathname + (p.toString() ? "?" + p : "");
  history.replaceState(null, "", url);
  buildCrumb();
}

function restoreFromUrl(search) {
  const p = new URLSearchParams(typeof search === "string" ? search : location.search);
  const step = Number(p.get("step"));
  if (!Number.isNaN(step) && p.get("step") !== null) setStep(step, { quiet: true });
  const sel = p.get("sel");
  if (sel && DATA.sites.some(s => s.id === sel)) showSummary(sel);
  else buildCrumb();
}

// ============================================================ flow: Sweden -> river -> plant
function fitRiver(r) {
  const pts = riverSites(r).map(s => [s.lat, s.lon]);
  if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.2), { maxZoom: 10 });
}
function leaveSite() {
  selected = null;
  setEditing(false);
  clearReach();
  $("panel-site").hidden = true;
  $("panel-site").innerHTML = "";
}
// Screen 7: the uncertain plants grouped by river. Only rivers with a real cluster get a bubble,
// so bubbles do not pile on top of each other.
function goSweden() {
  leaveSite();
  $("panel-plan").hidden = false;
  view = "sweden";
  setView("map");
  map.fitBounds(L.latLngBounds(DATA.sites.map(s => [s.lat, s.lon])).pad(0.05));
  buildRiverLayer(); buildPlanLists(); syncUrl();
  announce("Sweden overview.");
}
function goRiver(r) {
  leaveSite();
  $("panel-plan").hidden = false;
  river = r; view = "river";
  setView("map");
  fitRiver(r);
  buildRiverLayer(); buildPlanLists(); syncUrl();
  announce(`${r}: ${uncertainOn(r).length} uncertain plants.`);
}
// Zoomed out: numbered bubbles, grouped by river. Zoomed in: the plant names of the river in view.
// Rivers whose bubbles would overlap at this zoom share one bubble, so the numbers always add up
// to all uncertain plants. The campaign river keeps a bubble of its own.
function riverGroups() {
  const by = {};
  DATA.sites.filter(isUncertain).forEach(s => { (by[s.river] = by[s.river] || []).push(s); });
  const centre = l => [l.reduce((m, s) => m + s.lat, 0) / l.length, l.reduce((m, s) => m + s.lon, 0) / l.length];
  const groups = [];
  Object.entries(by)
    .sort((a, b) => (b[0] === CAMPAIGN_RIVER) - (a[0] === CAMPAIGN_RIVER) || b[1].length - a[1].length)
    .forEach(([r, l]) => {
      const p = map.project(centre(l), map.getZoom());
      const near = groups.find(g => g.rivers[0] !== CAMPAIGN_RIVER && r !== CAMPAIGN_RIVER && g.p.distanceTo(p) < 44);
      if (near) { near.rivers.push(r); near.sites.push(...l); }
      else groups.push({ p, at: centre(l), rivers: [r], sites: [...l] });
    });
  return groups;
}
function buildRiverLayer() {
  if (!map) return;
  if (riverLayer) map.removeLayer(riverLayer);
  riverLayer = L.layerGroup();
  updateMarkers(); // back to hover tooltips before adding the permanent names
  Object.values(markers).forEach(m => { const el = m.getElement(); if (el) el.style.display = ""; });
  if (criteria.size || showDiscarded) { riverLayer.addTo(map); return; } // filtering: one dot per matching plant
  if (view === "sweden") {
    const groups = riverGroups();
    groups.forEach(g => {
      // the name goes to the left when another bubble sits where it would be written on the right
      const crowded = groups.some(o => o !== g && o.p.x > g.p.x && o.p.x - g.p.x < 140 && Math.abs(o.p.y - g.p.y) < 28);
      const r = g.rivers[0], n = g.sites.length, more = g.rivers.length - 1;
      const label = `${g.rivers.join(", ")}: ${n} uncertain. Zoom in.`;
      const mk = L.marker(g.at, { title: label, alt: label, keyboard: true,
        icon: L.divIcon({ className: "river-bubble" + (r === CAMPAIGN_RIVER ? " start" : ""), html: String(n), iconSize: [32, 32] }) });
      mk.on("click keypress", () => {
        if (!more) return goRiver(r);
        river = r;
        map.fitBounds(L.latLngBounds(g.sites.map(s => [s.lat, s.lon])).pad(0.3), { maxZoom: 8 });
      });
      mk.bindTooltip(r === CAMPAIGN_RIVER ? `${esc(r)}: start here` : esc(r) + (more ? ` +${more}` : ""),
        { direction: crowded ? "left" : "right", offset: [crowded ? -16 : 16, 0], permanent: true, className: "name-label" });
      riverLayer.addLayer(mk);
      // the bubble stands for these plants, so their dots are put away
      g.sites.forEach(s => { const el = markers[s.id] && markers[s.id].getElement(); if (el) el.style.display = "none"; });
    });
  } else {
    uncertainOn(river).forEach(s => {
      const m = markers[s.id];
      if (!m || isOut(s, currentStep)) return;
      m.unbindTooltip();
      m.bindTooltip(esc(s.name), { permanent: true, direction: "right", offset: [10, 0], className: "name-label" });
    });
  }
  riverLayer.addTo(map);
}
// Screen 5: river data in the panel. Only what the inputs actually contain.
function showRiver(r) {
  leaveSite();
  river = r; view = "river";
  setView("map");
  fitRiver(r);
  const all = riverSites(r), unc = uncertainOn(r);
  const fit = all.filter(s => s.class === "suitable").length;
  const big = all.filter(s => s.Q50).sort((a, b) => b.Q50 - a.Q50)[0];
  $("panel-plan").hidden = true;
  const host = $("panel-site");
  host.hidden = false;
  host.innerHTML = `<div class="panel-section">
    <p><button type="button" class="btn" id="river-back">&larr; Back to the plan</button></p>
    <h2>${esc(r)}</h2>
    <p class="river-legend">
      <span>${all.length} plants on the river</span>
      <span><i class="uncertain" aria-hidden="true">?</i>${unc.length} uncertain, to measure</span>
      <span><i class="suitable" aria-hidden="true">✓</i>${fit} suitable without measuring</span>
    </p>
    <div class="pcard">
    <h3>River characteristics</h3>
    <dl class="kv rows">
      <dt>Flow</dt><dd>${big ? `Q50 ${fmt(big.Q50, 0)}, Q95 ${fmt(big.Q95, 0)} m³/s at ${esc(big.name)} <span class="q">(SMHI ${DATA.config.flow_period || ""})</span>` : "–"}</dd>
      <dt>Regime</dt><dd>Daily flow data: changes within the day are not visible.</dd>
      <dt>Capacity</dt><dd>${fmt(all.reduce((m, s) => m + (Number(s.capacity_mw) || 0), 0), 0)} MW across ${all.length} plants</dd>
      <dt>Ice, access</dt><dd class="q">No data in this version</dd>
    </dl>
    </div>
    <div class="pcard">
    <h3>Plants on this river</h3>
    <ul class="plain-list">${unc.map(s => `<li><button type="button" class="river-plant" data-id="${s.id}">
      <span><b>${esc(s.name)}</b>, uncertain: ${actionText(s)}</span><span aria-hidden="true">›</span></button></li>`).join("")}</ul>
    <p class="sub">${all.length - unc.length} others on this river are ruled out or not assessed. The List view shows why.</p>
    </div>
  </div>`;
  $("river-back").onclick = () => goRiver(r);
  host.querySelectorAll("[data-id]").forEach(b => b.onclick = () => showSummary(b.dataset.id));
  buildRiverLayer(); syncUrl();
  announce(`${r}. ${unc.length} uncertain plants.`);
}
// Screen 4: editing takes the whole width, with the reach tools floating on the satellite map.
function setEditing(on) {
  const shell = $("shell");
  if (shell.classList.contains("editing") === on) return;
  shell.classList.toggle("editing", on);
  $("edit-card").hidden = !on;
  if (map) setTimeout(() => map.invalidateSize(), 0);
}
function startEditing(s) {
  if (!reachLayer) drawReach(s);
  setEditing(true);
  syncViewSwitch("sat");
  buildCrumb();
  $("edit-done").focus();
  announce(`Editing the reach of ${s.name}.`);
}
