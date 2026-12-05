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
const fmt = (x, d = 2) => (x === null || x === undefined || x === "" || isNaN(Number(x))) ? "–"
  : Number(x).toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d });
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const resolve = (c) => c.startsWith("var(") ? css(c.slice(4, -1)) : c;
const ALL_DESC = "Every plant in the selection before anything has been removed.";

let DATA, GEOM = {}, DEM = {}, SGU = {}, SAVED = {}, AUTO = {}, map, markers = {}, currentStep = 6;
let baseLayers, reachLayer = null, reachLegend = null;

// Step at which a site drops out (class unsuitable in step 5 counts as removed there).
const outStep = (s) => s.removed_at_step ?? (s.class === "unsuitable" ? 5 : null);
const isOut = (s, k) => outStep(s) !== null && outStep(s) <= k;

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
  buildSoft();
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
  const c = k >= 5 ? resolve(classColor(s)) : resolve("var(--accent)");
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
  const ctl = L.control({ position: "topright" });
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
  map = L.map("map", { scrollWheelZoom: true });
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
  L.control.layers(baseLayers, { "Place names": labels }, { position: "topright", collapsed: false }).addTo(map);
  imageryControl(satellite).addTo(map);
  DATA.sites.forEach(s => {
    const m = L.circleMarker([s.lat, s.lon], siteStyle(s, currentStep)).addTo(map);
    m.on("click", () => showFactsheet(s.id, { scroll: false }));
    markers[s.id] = m;
  });
  map.fitBounds(L.latLngBounds(DATA.sites.map(s => [s.lat, s.lon])).pad(0.15));
  viewButtons().addTo(map);
}

// Map buttons under the zoom: centre on the outlet of the open plant, and back to all of Sweden.
function viewButtons() {
  const ctl = L.control({ position: "topleft" });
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
    const status = out ? `Removed at step ${outStep(s)}: ${s.reason}`
      : currentStep >= 5 ? `${classLabel(s)} – ${s.reason}` : "Remaining";
    m.bindTooltip(`<b>${s.name}</b> (${s.river})<br>${status}`);
    if (!out) m.bringToFront();
  });
}

function buildLegend() {
  const items = currentStep >= 5
    ? [`<div><span class="dot suitable" style="background:${CLASS.suitable.color}">${CLASS.suitable.icon}</span>Suitable</div>`,
       `<div><span class="dot" style="background:${TIER.promising.color}">?</span>Uncertain – promising</div>`,
       `<div><span class="dot uncertain" style="background:${CLASS.uncertain.color}">?</span>Uncertain – open / needs head data</div>`,
       `<div><span class="dot unsuitable" style="background:${CLASS.unsuitable.color}">${CLASS.unsuitable.icon}</span>Unsuitable</div>`]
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
  el.innerHTML = ranked.map(s => `<li data-id="${s.id}"><b>${s.name}</b> <span class="pill">${CLASS[s.class].icon} ${classLabel(s)}</span>
    <span class="meta">Relevance ${s.relevance} · ${s.river} · P(velocity) = ${fmt(s.mc.P_velocity)} · depth: ${s.depth_basis}${s.warnings.length ? ` · ⚠ ${s.warnings.length}` : ""}</span>
    <span class="meta">${s.next_measurement ? "Next: " + s.next_measurement.measurement : "Confirm on site"}</span></li>`).join("");
  el.querySelectorAll("li[data-id]").forEach(li => li.onclick = () => showFactsheet(li.dataset.id, { scroll: "map" }));
}

// Scoreboard: remaining plants ranked by P(depth, best estimate) x P(velocity) x P(width <= config.soft.max_width_m).
function buildSoft() {
  const el = document.getElementById("soft");
  if (!el) return;
  const w = DATA.config.soft ? DATA.config.soft.max_width_m : 70;
  document.getElementById("soft-width").textContent = w;
  const list = DATA.sites.filter(s => s.soft_rank).sort((a, b) => a.soft_rank - b.soft_rank);
  el.innerHTML = list.map(s => {
    const t = s.tailrace;
    const dep = s.deposits ? `Banks: ${s.deposits}${s.n_range ? ` · n ${s.n_range[0]}–${s.n_range[1]}` : ""}` : "Banks: no soil-map data";
    const tail = t ? `Tailrace depth ≈ ${fmt(t.h_nominal, 1)} m (${fmt(t.h_p05_p95[0], 1)}–${fmt(t.h_p05_p95[1], 1)}) · turbine flow ${fmt(t.Q_design, 0)} m³/s · head ${fmt(t.head_m, 0)} m (${t.head_source})${t.Q_capped ? ", capped at 2.5 × Q50" : ""}`
                     : "No tailrace estimate (no head)";
    // the team's preference: 20–30 m at the placement, at most 70 m; the narrowest section is where a zone goes
    const zw = (s.zones || []).map(z => z.width).filter(v => v), nw = zw.length ? Math.min(...zw) : null;
    const ideal = nw !== null && nw >= 20 && nw <= 30;
    return `<li data-id="${s.id}"><b>${s.name}</b>${ideal ? ` <span class="pill">ideal width</span>` : ""}
    <span class="pill">${s.soft_score === null ? "–" : Math.round(s.soft_score * 100) + " %"}</span>
    <span class="meta">${classLabel(s)} · width ${fmt(s.B, 0)} m${nw !== null ? `, narrowest ${fmt(nw, 0)} m` : ""}: P(width ≤ ${w} m) = ${fmt(s.P_width)} · P(depth × velocity) = ${fmt(s.P_best)} · P(velocity) = ${fmt(s.mc.P_velocity)}${s.bed_factor < 1 ? ` · soft bed ×${fmt(s.bed_factor)}` : ""}${s.warnings.length ? ` · ⚠ ${s.warnings.length}` : ""}</span>
    <span class="meta">${tail}</span>
    <span class="meta">${dep}</span>
    <span class="meta">${s.next_measurement ? "Next: " + s.next_measurement.measurement : "Confirm on site"}</span></li>`;
  }).join("");
  el.querySelectorAll("li[data-id]").forEach(li => li.onclick = () => showFactsheet(li.dataset.id, { scroll: "map" }));
}

// All-sites table: click a column header (or pick in the menu) to sort; click again to reverse.
const TABLE_COLS = [
  { h: "Relevance", v: s => s.relevance, t: s => s.relevance },
  { h: "Plant", v: s => s.name, t: s => s.name },
  { h: "JRC id", v: s => s.jrc_id, t: s => s.jrc_id },
  { h: "River", v: s => s.river, t: s => s.river },
  { h: "MW", v: s => s.capacity_mw, t: s => fmt(s.capacity_mw, 0), num: true, desc: true },
  { h: "Q50", v: s => s.Q50, t: s => fmt(s.Q50, 0), num: true, desc: true },
  { h: "Q95", v: s => s.Q95, t: s => fmt(s.Q95, 0), num: true, desc: true },
  { h: "Width B m", v: s => s.B, t: s => fmt(s.B, 0), num: true },
  { h: "Head m", v: s => s.tailrace?.head_m, t: s => fmt(s.tailrace?.head_m, 0), num: true, desc: true },
  { h: "h(Q95) m", v: s => s.mc?.h95_nominal, t: s => fmt(s.mc?.h95_nominal), num: true, desc: true },
  { h: "Tailrace depth m", v: s => s.tailrace?.h_nominal, t: s => fmt(s.tailrace?.h_nominal, 1), num: true, desc: true },
  { h: "v(Q50) m/s", v: s => s.mc?.v50_nominal, t: s => fmt(s.mc?.v50_nominal), num: true, desc: true },
  { h: "P(depth)", v: s => s.mc?.P_depth, t: s => fmt(s.mc?.P_depth), num: true, desc: true },
  { h: "P(velocity)", v: s => s.mc?.P_velocity, t: s => fmt(s.mc?.P_velocity), num: true, desc: true },
  { h: "P(suitable)", v: s => s.mc?.P_suitable, t: s => fmt(s.mc?.P_suitable), num: true, desc: true },
  { h: "Promise", v: s => s.promise, t: s => fmt(s.promise), num: true, desc: true },
  { h: "Bank deposit (SGU)", v: s => (SGU[s.id] || {}).text || "", t: s => (SGU[s.id] || {}).text || "–" },
  { h: "P(width ok)", v: s => s.P_width, t: s => fmt(s.P_width), num: true, desc: true },
  { h: "Bed factor", v: s => s.bed_factor, t: s => fmt(s.bed_factor), num: true },
  { h: "Soft score", v: s => s.soft_score, t: s => fmt(s.soft_score), num: true, desc: true },
  { h: "Class", v: s => s.class, t: s => `${CLASS[s.class].icon} ${classLabel(s)}` },
  { h: "Removed at step", v: s => outStep(s) ?? 99, t: s => outStep(s) ? outStep(s) + " – " + s.reason : "–", num: true },
  { h: "Next measurement", v: s => s.next_measurement ? PARAM_NAME[s.next_measurement.parameter] : "", t: s => s.next_measurement ? PARAM_NAME[s.next_measurement.parameter] : "–" },
];
const tableSort = { col: -1, dir: 1, river: "", cls: "", mwMin: null, mwMax: null };
function buildTable() {
  const t = document.getElementById("table");
  if (!document.getElementById("table-sort")) {
    const bar = document.createElement("div");
    bar.className = "table-sort";
    bar.innerHTML = `<label>Sort by <select id="table-sort"><option value="-1">original order</option>
      ${TABLE_COLS.map((c, i) => `<option value="${i}">${c.h}</option>`).join("")}</select></label>
      <button class="close" id="table-dir" title="Reverse the order">↓ high first</button>
      <label>River <select id="table-river"><option value="">all</option>
        ${[...new Set(DATA.sites.map(s => s.river).filter(Boolean))].sort((a, b) => a.localeCompare(b, "sv")).map(r => `<option>${r}</option>`).join("")}</select></label>
      <label>Class <select id="table-class"><option value="">all</option>
        ${Object.keys(CLASS).filter(k => DATA.sites.some(s => s.class === k)).map(k => `<option value="${k}">${CLASS[k].icon} ${CLASS[k].label}</option>`).join("")}</select></label>
      <label>MW <input type="number" id="table-mw-min" min="0" step="10" placeholder="min" style="width:70px">
        – <input type="number" id="table-mw-max" min="0" step="10" placeholder="max" style="width:70px"></label>
      <span id="table-count" class="sub"></span>`;
    t.parentElement.before(bar);
    document.getElementById("table-sort").onchange = e => {
      tableSort.col = +e.target.value; tableSort.dir = TABLE_COLS[tableSort.col]?.desc ? -1 : 1; buildTable();
    };
    document.getElementById("table-dir").onclick = () => { tableSort.dir *= -1; buildTable(); };
    document.getElementById("table-river").onchange = e => { tableSort.river = e.target.value; buildTable(); };
    document.getElementById("table-class").onchange = e => { tableSort.cls = e.target.value; buildTable(); };
    const num = v => (v === "" ? null : Number(v));
    document.getElementById("table-mw-min").oninput = e => { tableSort.mwMin = num(e.target.value); buildTable(); };
    document.getElementById("table-mw-max").oninput = e => { tableSort.mwMax = num(e.target.value); buildTable(); };
  }
  let sites = DATA.sites.filter(s => (!tableSort.river || s.river === tableSort.river) && (!tableSort.cls || s.class === tableSort.cls)
    && (tableSort.mwMin == null || s.capacity_mw >= tableSort.mwMin) && (tableSort.mwMax == null || s.capacity_mw <= tableSort.mwMax));
  document.getElementById("table-count").textContent = `${sites.length} of ${DATA.sites.length} sites`;
  const c = TABLE_COLS[tableSort.col];
  if (c) sites.sort((a, b) => {
    const x = c.v(a), y = c.v(b), ex = x == null || x === "" || Number.isNaN(x), ey = y == null || y === "" || Number.isNaN(y);
    if (ex || ey) return ex - ey;                                   // missing values last either way
    return (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "sv")) * tableSort.dir;
  });
  document.getElementById("table-sort").value = tableSort.col;
  document.getElementById("table-dir").textContent = tableSort.dir < 0 ? "↓ high first" : "↑ low first";
  const rows = sites.map(s => `<tr data-id="${s.id}">${TABLE_COLS.map(col => `<td${col.num ? ' class="num"' : ""}>${col.t(s) ?? "–"}</td>`).join("")}</tr>`).join("");
  t.innerHTML = `<thead><tr>${TABLE_COLS.map((col, i) => `<th data-col="${i}" class="sortable${i === tableSort.col ? " sorted" : ""}">${col.h}${i === tableSort.col ? (tableSort.dir < 0 ? " ▼" : " ▲") : ""}</th>`).join("")}</tr></thead><tbody>${rows}</tbody>`;
  t.querySelectorAll("th[data-col]").forEach(th => th.onclick = () => {
    const i = +th.dataset.col;
    if (i === tableSort.col) tableSort.dir *= -1; else { tableSort.col = i; tableSort.dir = TABLE_COLS[i].desc ? -1 : 1; }
    buildTable();
  });
  t.querySelectorAll("tbody tr").forEach(tr => tr.onclick = () => showFactsheet(tr.dataset.id, { scroll: "map" }));
}

// ------------------------------------------------------------------ fact sheet
function showFactsheet(id, opts = { scroll: "sheet" }) {
  const s = DATA.sites.find(x => x.id === id);
  focusId = id;
  const c = DATA.config.criteria;
  const el = document.getElementById("factsheet");
  const K = CLASS[s.class];
  const has = v => v !== "" && v !== null && v !== undefined;
  el.hidden = false;
  el.innerHTML = `
    <button class="close" aria-label="Close fact sheet">Close</button>
    <h2>${s.name} <span class="pill"><span class="dot ${s.class}" style="background:${classColor(s)}">${K.icon}</span>${classLabel(s)}</span></h2>
    <p class="sub">${s.river} · ${fmt(s.capacity_mw, 0)} MW · type ${s.type}${s.comment ? " · " + s.comment : ""}</p>
    <p><b>Relevance ${RELEVANCE[s.relevance]}.</b> ${s.relevance_reason}</p>
    ${GEOM[s.id] ? `<p><button class="close show-reach" style="float:none">Show the outlet and 1 km downstream on the satellite map</button></p>${GEOM[s.id].src === "osm" ? `<p class="sub">River too narrow for SWORD: the line is the OpenStreetMap waterway nearest the plant. Draw the outlet and banks on the satellite image (switch years to see low water).</p>` : ""}` : `<p class="sub">No river line for this site (no SWORD river and no waterway in OpenStreetMap near the plant).</p>`}
    ${s.next_measurement ? `<p class="next"><b>Recommended next measurement:</b> ${s.next_measurement.measurement}<br><span class="sub">${s.next_measurement.why}</span>
      ${s.next_measurement.then ? `<br><b>Then:</b> ${s.next_measurement.then.measurement}` : ""}</p>` : ""}
    ${(s.warnings || []).map(v => `<p class="next" style="border-color:var(--warn)">⚠ ${v}</p>`).join("")}
    ${outStep(s) ? `<p class="next" style="border-color:var(--out)"><b>Removed at step ${outStep(s)}:</b> ${s.reason}</p>` : ""}
    <div class="fs-grid">
      <div>
        <h3>Criteria</h3>
        <dl class="kv">
          <dt>Depth basis</dt><dd>${s.depth_basis}</dd>
          ${SGU[s.id] ? `<dt>Deposits beside the river</dt><dd>${SGU[s.id].text}<br><span class="sub">SGU soil map along the 1 km reach (${SGU[s.id].n} bank points; water and unclassified left out). It shows the banks, not the bed: till, bedrock and gravel suggest a hard, stable bed; sand and silt a bed that can scour and fill in; fill is embankments or the tailrace.</span></dd>` : ""}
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
          <dt>Width B</dt><dd>${fmt(s.B, 0)} m${s.manual_widths && s.manual_widths.length ? ` <span class="sub">(${s.B_source}; SWORD alone ${fmt(s.B_sword, 0)} m)</span>` : ""}</dd>
          <dt>Slope S</dt><dd>${fmt(s.S * 1000, 2)} ‰${s.S_range ? ` <span class="sub">(drawn ${fmt(s.S_range[0] * 1000, 2)}–${fmt(s.S_range[1] * 1000, 2)} ‰)</span>` : ""}</dd>
          ${s.mc_basis ? `<dt>Manning at</dt><dd>${s.mc_basis}</dd>` : ""}
          ${s.banks ? `<dt>Banks (indicator)</dt><dd>${s.banks.text}</dd>` : ""}
          <dt>Flow source</dt><dd>${s.flow_source || "–"}</dd>
          <dt>Flow estimate level</dt><dd>${s.flow_level || "–"}</dd>
          <dt>Slope from</dt><dd>${s.S_source || "–"}</dd>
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

// ------------------------------------------------------------------ reach editor
// Everything is done on the website: drag the yellow 1 km reach onto the river (the SWORD outlet stays as a
// fixed point), drag either bank of a cross-section, measure more often than the ~200 m SWORD nodes, place a
// 10 × 20 m zone, and "Save for everyone": the edit is committed to docs/data/edits.json on GitHub, where an
// Action reruns screening.py and redeploys the site.
const KY = 111320;
const ZONE_COLOR = "#00e5ff";
const BANK_COLOR = "#e0201b", BANK_STRIP_M = 10;   // bank-slope strips outside each bank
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

// Narrowest cross-section of each channel that still holds the 10 m wide zone (with 1 m to spare on each side).
function suggestedZones() {
  return edit.chs.map((c, i) => withChannel(i, () => {
    const all = samples(), S = (all.length > 2 ? all.slice(1, -1) : all).filter(s => s.w >= ZONE_WID + 2);   // ends sit where strips split or merge
    if (!S.length) return null;
    const score = s => { const p = profileAt(i, s.d); return p ? p.v50_lo + p.v50 * 1e-3 : null; };   // fastest water where the zone fits, with the low end of the slope
    const withP = S.filter(s => score(s) !== null);
    const s = withP.length ? withP.reduce((a, b) => (score(b) > score(a) ? b : a)) : S.reduce((a, b) => (b.w < a.w ? b : a));
    return { ch: i, d: s.d, w: s.w, c: s.cll, angle: Math.atan2(-s.nx, s.ny) * 180 / Math.PI, p: withP.length ? profileAt(i, s.d) : null };
  })).filter(Boolean);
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

  // Bank slope from Lantmäteriet's ground model: a red strip BANK_STRIP_M wide outside each bank, darker where
  // the bank is steeper (angle over 10 m up from the laser shoreline). Indicator only.
  if (edit.showBanks) {
    const P = S.map(s => ({ bank: bankDegAt(edit.ai, s.d) }));
    for (let i = 0; i < S.length - 1; i++) {
      const a = S[i], b = S[i + 1];
      [0, 1].forEach(side => {
        const vals = [P[i], P[i + 1]].map(p => (p && p.bank ? p.bank[side] : null)).filter(v => v !== null);
        if (!vals.length) return;
        const deg = vals.reduce((x, y) => x + y, 0) / vals.length;
        const sg = side ? -1 : 1, w = BANK_STRIP_M;
        const e1 = side ? a.rgt : a.lft, e2 = side ? b.rgt : b.lft;
        const quad = [e1, e2, [e2[0] + sg * b.nx * w, e2[1] + sg * b.ny * w], [e1[0] + sg * a.nx * w, e1[1] + sg * a.ny * w]];
        const cls = deg >= 30 ? "steep" : deg >= 10 ? "moderate" : "gentle";
        layers.push(L.polygon(quad.map(c => xyToLL(c[0], c[1])), { stroke: false, fillColor: BANK_COLOR,
          fillOpacity: 0.1 + 0.7 * Math.min(deg / 40, 1), bubblingMouseEvents: false })
          .bindTooltip(`${side ? "Right" : "Left"} bank ${Math.round(deg)}° (${cls}), ${Math.round(a.d - edit.start)} m below the release point –
            from Lantmäteriet's ground model; steep banks often go with deep water near them. An indicator, not a depth.`, { sticky: true }));
      });
    }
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
          width and slope (depth ${z.p.h95.toFixed(1)} m at Q95, ${z.p.v50.toFixed(2)} m/s at Q50). Click to use it as the zone.`
        : `Suggested zone${edit.chs.length > 1 ? `, channel ${z.ch + 1}` : ""}: narrowest point, ${Math.round(z.w)} m wide,
        ${Math.round(z.d - edit.chs[z.ch].start)} m below its start – usually the deepest and fastest water. Click to use it as the zone.`, { sticky: true });
    r.on("click", () => { if (suppressClick) return; edit.zone = { c: z.c.slice(), angle: z.angle }; edit.align = false; renderEdit(); });
    layers.push(r);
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
        ? `<label><input type="checkbox" id="rt-banks"${edit.showBanks ? " checked" : ""}> Show bank slope (red, 10 m outside each bank)</label>` : ""}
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
      <div class="rt-row"><button class="close" id="rt-zone">Place 10 × 20 m zone</button></div>
      <div id="rt-zone-ctl" hidden>
        <label><input type="checkbox" id="rt-align"${edit.align ? " checked" : ""}> Align with the flow</label>
        <label>Rotation <input type="range" id="rt-angle" min="0" max="179" step="1"></label>
      </div>
      <div id="rt-zone-status" class="sub"></div>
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
      <div class="sub" id="rt-login">${login ? `Saving as ${esc(login)} · <a href="#" id="rt-logout">forget token</a>` : ""}</div>
    </div>`;
    const $ = id => d.querySelector("#" + id);
    $("rt-spacing").onchange = e => { edit.spacing = Number(e.target.value); renderEdit(); };
    $("rt-widths").onchange = e => { edit.showWidths = e.target.checked; renderEdit(); };
    if ($("rt-banks")) $("rt-banks").onchange = e => { edit.showBanks = e.target.checked; saveDraft(); renderEdit(); };
    $("rt-osm").onclick = () => autoChannels(false);
    $("rt-zone").onclick = () => { if (edit.zone) { edit.zone = null; renderEdit(); } else placeZone(); };
    $("rt-align").onchange = e => { edit.align = e.target.checked; renderEdit(); };
    $("rt-angle").oninput = e => {
      if (!edit.zone) return;
      edit.align = false; $("rt-align").checked = false; edit.zone.angle = Number(e.target.value); scheduleRender();
    };
    $("rt-share").oninput = e => { edit.share = e.target.value === "" ? null : Math.max(0, Math.min(100, Number(e.target.value))); scheduleRender(); };
    $("rt-save").onclick = saveForEveryone;
    $("rt-undo").onclick = () => { Object.assign(edit, stateFromRecord(recordOf(edit.saved))); edit.ai = 0; buildChannelRow(); renderEdit(); };
    $("rt-reset").onclick = () => { edit.chs = [channelState({})]; edit.ai = 0; edit.zone = null; buildChannelRow(); renderEdit(); };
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
    d.innerHTML = `<details${map.getSize().x >= 700 ? " open" : ""}><summary><b>${s.name}</b> – legend</summary>
      <div><span class="dot" style="background:#191919;border:2px solid ${warn};color:${warn}">✥</span>Release point (drag along the river)</div>
      <div><span class="sw" style="background:${warn}"></span>Assessed reach below the release point</div>
      <div><span class="dot" style="background:${warn};border-color:#191919"></span>Outlet according to SWORD (fixed)</div>
      <div><span class="ln solid"></span>Cross-section: drag the end dots onto the banks, the middle dot sideways</div>
      <div><span class="sw" style="background:${ZONE_COLOR}"></span>Bank set by hand / 10 × 20 m zone</div>
      <div><span class="sw" style="background:linear-gradient(90deg, rgba(224,32,27,0.15), rgba(224,32,27,0.8))"></span>Bank slope, 10 m outside each bank: light gentle (&lt; 10°) – dark steep (≥ 30°)</div>
      <div><span class="ln"></span>Past the dam to the outlet</div>
      <div><span class="ln dot"></span>Further downstream</div>
      <div><span class="dot out" style="border-color:#fff"></span>JRC coordinate</div>
      <div class="sub">Outlet: ${s.outlet_source || "–"}.${s.sword_unreliable === "1" ? " SWORD marks this reach as unreliable." : ""}
      ${s.edited_by ? `Last edited by ${esc(s.edited_by)}.` : ""}</div></details>`;
    return d;
  };
  reachLegend.addTo(map);
  if (!map.hasLayer(baseLayers["Satellite"])) {
    map.removeLayer(baseLayers["Map"]);
    map.addLayer(baseLayers["Satellite"]);
  }
  map.fitBounds(L.latLngBounds([...g.fore.map(ll), ...g.window.map(ll), g.jrc]).pad(0.3), { maxZoom: 16 });
  startEdit(s, g);
}
