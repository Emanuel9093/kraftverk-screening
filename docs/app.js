"use strict";

const KLASS = {
  lamplig:   { label: "Lämplig",   icon: "✓", color: "var(--good)" },
  osaker:    { label: "Osäker",    icon: "?", color: "var(--warn)" },
  olamplig:  { label: "Olämplig",  icon: "✕", color: "var(--crit)" },
  ej_bedomd: { label: "Ej bedömd", icon: "–", color: "var(--out)" },
};
const PARAM_NAMN = { B: "Bredd (B)", S: "Lutning (S)", Q: "Flöde (Q)", n: "Skrovlighet (n)",
  kh: "Lokalt djup (djupfåra)", kv: "Lokal hastighet" };
const RELEVANS = { A: "A – undersök först", B: "B – därefter", C: "C – dämning nedströms", D: "D – utanför urvalet" };
const fmt = (x, d = 2) => (x === null || x === undefined || x === "" || isNaN(Number(x))) ? "–"
  : Number(x).toLocaleString("sv-SE", { minimumFractionDigits: d, maximumFractionDigits: d });
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const resolve = (c) => c.startsWith("var(") ? css(c.slice(4, -1)) : c;

let DATA, GEOM = {}, map, markers = {}, currentStep = 6;
let baseLayers, reachLayer = null, reachLegend = null;

// Steg då anläggningen faller bort (klass olämplig i steg 5 räknas som bortsorterad där).
const outStep = (s) => s.bortsorterad_i_steg ?? (s.klass === "olamplig" ? 5 : null);
const isOut = (s, k) => outStep(s) !== null && outStep(s) <= k;

Promise.all([
  fetch("data/results.json").then(r => r.json()),
  fetch("data/geometry.json").then(r => r.ok ? r.json() : {}).catch(() => ({})),
]).then(([data, geom]) => { GEOM = geom; init(data); });

function init(data) {
  DATA = data;
  data.sites.forEach(s => { s.mc = s.mc || { kanslighet: {}, h95_p05_p95: [null, null], v50_p05_p95: [null, null] }; });
  document.getElementById("generated").textContent = data.genererad;
  const u = data.config.osakerhet;
  document.getElementById("mc-desc").textContent =
    `${data.config.n_draws.toLocaleString("sv-SE")} dragningar per anläggning: n ∈ [${fmt(u.n[0], 3)}; ${fmt(u.n[1], 3)}], ` +
    `B ±${u.B_rel * 100} %, Q ±${u.Q_rel * 100} %, S ±${u.S_rel * 100} % (likformiga fördelningar).`;
  document.getElementById("measure-table").innerHTML = Object.entries(data.nasta_matning_karta)
    .map(([p, m]) => `<tr><td>${PARAM_NAMN[p]}</td><td>${m}</td></tr>`).join("");
  const b = document.getElementById("demo-banner");
  b.hidden = false;
  b.textContent = `${data.sites.length} kraftverk ur JRC. Flöde: uppmätt dygnsvattenföring från SMHI ${data.config.flodesperiod || ""}, skalad till kraftverket. ` +
    `Bredd, lutning och dämning: SWORD v17c. Djup och hastighet i en lokal 10 × 20 m-zon finns inte i öppna data – därför blir ingen anläggning bättre än osäker utan mätning.`;
  buildSteps();
  buildMap();
  buildTable();
  setStep(6);
}

// ------------------------------------------------------------------ steg
function buildSteps() {
  const nav = document.getElementById("steps");
  const all = [{ nr: 0, namn: "Alla kandidater", beskrivning: "Alla kraftverk i urvalet innan något sorterats bort." }, ...DATA.steg];
  nav.innerHTML = all.map(s => `<button data-step="${s.nr}" aria-pressed="false">${s.nr ? s.nr + ". " : ""}${s.namn}</button>`).join("");
  nav.addEventListener("click", e => { const b = e.target.closest("button"); if (b) setStep(+b.dataset.step); });
}

function setStep(k) {
  currentStep = k;
  document.querySelectorAll("#steps button").forEach(b => b.setAttribute("aria-pressed", String(+b.dataset.step === k)));
  const s = DATA.steg.find(x => x.nr === k);
  document.getElementById("step-desc").textContent = s ? s.beskrivning : "Alla kraftverk i urvalet innan något sorterats bort.";
  updateMarkers();
  buildFunnel();
  buildLegend();
  buildRanking();
}

function remainingAfter(k) {
  if (k === 6) return DATA.sites.filter(s => s.klass === "osaker").length;
  return DATA.sites.filter(s => !isOut(s, k)).length;
}

function buildFunnel() {
  const rows = [{ nr: 0, namn: "Alla kandidater" }, ...DATA.steg.map(s => ({ nr: s.nr, namn: s.nr === 6 ? "6. Osäkra att mäta" : `${s.nr}. ${s.namn}` }))];
  const max = DATA.sites.length;
  document.getElementById("funnel").innerHTML = rows.map(r => {
    const n = remainingAfter(r.nr);
    return `<div class="funnel-row ${r.nr === currentStep ? "active" : ""}" data-step="${r.nr}" title="${n} kvar efter: ${r.namn}">
      <span class="label">${r.namn}</span><div class="bar" style="width:${(n / max) * 100}%"></div><span class="n">${n}</span></div>`;
  }).join("");
  document.querySelectorAll(".funnel-row").forEach(el => el.onclick = () => setStep(+el.dataset.step));
}

// ------------------------------------------------------------------ karta
function siteStyle(s, k) {
  if (isOut(s, k)) return { color: resolve("var(--out)"), fillColor: resolve("var(--out)"), fillOpacity: 0.15, radius: 6, weight: 2 };
  const c = k >= 5 ? resolve(KLASS[s.klass].color) : resolve("var(--accent)");
  return { color: resolve("var(--surface)"), fillColor: c, fillOpacity: 1, radius: 9, weight: 2 };
}

function buildMap() {
  map = L.map("map", { scrollWheelZoom: true });
  const karta = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "© OpenStreetMap-bidragsgivare",
  });
  const satellit = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Bilder © Esri, Maxar, Earthstar Geographics och GIS User Community",
  });
  const namn = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Ortnamn © Esri",
  });
  baseLayers = { "Karta": karta, "Satellit": satellit };
  karta.addTo(map);
  L.control.layers(baseLayers, { "Ortnamn": namn }, { position: "topright", collapsed: false }).addTo(map);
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
    const status = out ? `Bortsorterad i steg ${outStep(s)}: ${s.skal}`
      : currentStep >= 5 ? `${KLASS[s.klass].label} – ${s.skal}` : "Kvar";
    m.bindTooltip(`<b>${s.namn}</b> (${s.alv})<br>${status}`);
    if (!out) m.bringToFront();
  });
}

function buildLegend() {
  const items = currentStep >= 5
    ? ["lamplig", "osaker", "olamplig"].map(k => `<div><span class="dot ${k}" style="background:${KLASS[k].color}">${KLASS[k].icon}</span>${KLASS[k].label}</div>`)
    : [`<div><span class="dot" style="background:var(--accent)"></span>Kvar</div>`];
  items.push(`<div><span class="dot out">–</span>Bortsorterad</div>`);
  document.getElementById("legend").innerHTML = items.join("");
}

// ------------------------------------------------------------------ ranking & tabell
function buildRanking() {
  const ranked = DATA.sites.filter(s => s.rank).sort((a, b) => a.rank - b.rank);
  const el = document.getElementById("ranking");
  if (!ranked.length) {
    el.innerHTML = `<li class="empty" style="list-style:none;margin-left:-22px">Ingen anläggning klarar screeningen med nuvarande indata. Se tabellen för var de faller bort.</li>`;
    return;
  }
  el.innerHTML = ranked.map(s => `<li data-id="${s.id}"><b>${s.namn}</b> <span class="pill">${KLASS[s.klass].icon} ${KLASS[s.klass].label}</span>
    <span class="meta">Relevans ${s.relevans} · ${s.alv} · P(hastighet) = ${fmt(s.mc.P_hastighet)} · djup: ${s.djup_underlag}</span>
    <span class="meta">${s.nasta_matning ? "Nästa: " + s.nasta_matning.matning : "Bekräfta på plats"}</span></li>`).join("");
  el.querySelectorAll("li[data-id]").forEach(li => li.onclick = () => showFactsheet(li.dataset.id, { scroll: "map" }));
}

function buildTable() {
  const head = ["Relevans", "Anläggning", "JRC-id", "Älv", "MW", "Q50", "Q95", "h(Q95) m", "v(Q50) m/s", "P(djup)", "P(hast.)", "P(lämplig)", "Klass", "Bortsorterad i steg", "Nästa mätning"];
  const rows = DATA.sites.map(s => `<tr data-id="${s.id}">
    <td>${s.relevans}</td><td>${s.namn}</td><td>${s.jrc_id}</td><td>${s.alv}</td><td class="num">${fmt(s.effekt_mw, 0)}</td>
    <td class="num">${fmt(s.Q50, 0)}</td><td class="num">${fmt(s.Q95, 0)}</td>
    <td class="num">${fmt(s.mc.h95_nominell)}</td><td class="num">${fmt(s.mc.v50_nominell)}</td>
    <td class="num">${fmt(s.mc.P_djup)}</td><td class="num">${fmt(s.mc.P_hastighet)}</td><td class="num">${fmt(s.mc.P_lamplig)}</td>
    <td>${KLASS[s.klass].icon} ${KLASS[s.klass].label}</td><td>${outStep(s) ? outStep(s) + " – " + s.skal : "–"}</td>
    <td>${s.nasta_matning ? PARAM_NAMN[s.nasta_matning.parameter] : "–"}</td></tr>`).join("");
  const t = document.getElementById("table");
  t.innerHTML = `<thead><tr>${head.map(h => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody>`;
  t.querySelectorAll("tbody tr").forEach(tr => tr.onclick = () => showFactsheet(tr.dataset.id, { scroll: "map" }));
}

// ------------------------------------------------------------------ faktablad
function showFactsheet(id, opts = { scroll: "sheet" }) {
  const s = DATA.sites.find(x => x.id === id);
  const k = DATA.config.kriterier;
  const el = document.getElementById("factsheet");
  const K = KLASS[s.klass];
  el.hidden = false;
  el.innerHTML = `
    <button class="close" aria-label="Stäng faktablad">Stäng</button>
    <h2>${s.namn} <span class="pill"><span class="dot ${s.klass}" style="background:${K.color}">${K.icon}</span>${K.label}</span></h2>
    <p class="sub">${s.alv} · ${fmt(s.effekt_mw, 0)} MW · typ ${s.typ}${s.kommentar ? " · " + s.kommentar : ""}</p>
    <p><b>Relevans ${RELEVANS[s.relevans]}.</b> ${s.relevans_motiv}</p>
    ${GEOM[s.id] ? `<p><button class="close show-reach" style="float:none">Visa utloppet och 1 km nedströms på satellitkartan</button></p>` : `<p class="sub">Ingen SWORD-geometri för den här anläggningen.</p>`}
    ${s.nasta_matning ? `<p class="next"><b>Rekommenderad nästa mätning:</b> ${s.nasta_matning.matning}<br><span class="sub">${s.nasta_matning.darfor}</span>
      ${s.nasta_matning.darefter ? `<br><b>Därefter:</b> ${s.nasta_matning.darefter.matning}` : ""}</p>` : ""}
    ${(s.varningar || []).map(v => `<p class="next" style="border-color:var(--warn)">⚠ ${v}</p>`).join("")}
    ${outStep(s) ? `<p class="next" style="border-color:var(--out)"><b>Bortsorterad i steg ${outStep(s)}:</b> ${s.skal}</p>` : ""}
    <div class="fs-grid">
      <div>
        <h3>Kriterier</h3>
        <dl class="kv">
          <dt>Djupunderlag</dt><dd>${s.djup_underlag}</dd>
          <dt>Medeldjup vid Q95</dt><dd>${fmt(s.mc.h95_nominell)} m (krav lokalt ≥ ${fmt(k.min_djup_m, 1)} m)</dd>
          <dt>Lokalt djup, 5–95 %</dt><dd>${fmt(s.mc.h95_p05_p95[0])} – ${fmt(s.mc.h95_p05_p95[1])} m</dd>
          <dt>Medelhastighet vid Q50</dt><dd>${fmt(s.mc.v50_nominell)} m/s (krav &gt; ${fmt(k.min_hastighet_ms, 1)} m/s)</dd>
          <dt>Lokal hastighet, 5–95 %</dt><dd>${fmt(s.mc.v50_p05_p95[0])} – ${fmt(s.mc.v50_p05_p95[1])} m/s</dd>
          <dt>P(djup)</dt><dd>${fmt(s.mc.P_djup)}</dd>
          <dt>P(hastighet)</dt><dd>${fmt(s.mc.P_hastighet)}</dd>
          <dt><b>P(lämplig)</b></dt><dd><b>${fmt(s.mc.P_lamplig)}</b></dd>
        </dl>
        <h3>Indata</h3>
        <dl class="kv">
          <dt>Q50 / Q95</dt><dd>${fmt(s.Q50, 0)} / ${fmt(s.Q95, 0)} m³/s</dd>
          <dt>Bredd B</dt><dd>${fmt(s.B, 0)} m</dd>
          <dt>Lutning S</dt><dd>${fmt(s.S * 1000, 2)} ‰</dd>
          <dt>Källa flöde</dt><dd>${s.kalla_flode}</dd>
          <dt>JRC-id</dt><dd>${s.jrc_id}</dd>
          <dt>Flödets nivå</dt><dd>${s.flode_niva || "–"}</dd>
          <dt>Lutning från</dt><dd>${s.S_kalla || "–"}</dd>
          <dt>Avrinningsområde</dt><dd>${s.facc_km2 ? fmt(s.facc_km2, 0) + " km² (SWORD)" : "–"}</dd>
          <dt>Vattenytans variation</dt><dd>${s.wse_range_swot_m ? fmt(s.wse_range_swot_m, 1) + " m (SWOT p10–p90)" : "–"}</dd>
          <dt>Sjö/magasin nedströms</dt><dd>${s.sjo_inom_m !== "" && s.sjo_inom_m != null ? fmt(s.sjo_inom_m, 0) + " m" : "ingen inom 2 km"}</dd>
          <dt>Nästa damm nedströms</dt><dd>${s.damm_inom_m !== "" && s.damm_inom_m != null ? fmt(s.damm_inom_m, 0) + " m" : "ingen inom 15 km"}</dd>
          <dt>Utlopp</dt><dd>${fmt(s.lat, 4)}, ${fmt(s.lon, 4)} – ${s.utlopp_kalla || "–"}</dd>
          <dt>Breddens osäkerhet</dt><dd>±${fmt((s.B_rel || DATA.config.osakerhet.B_rel) * 100, 0)} %</dd>
          <dt>JRC-koordinat</dt><dd>${s.jrc_lat ? fmt(s.jrc_lat, 3) + ", " + fmt(s.jrc_lon, 3) : "–"}</dd>
        </dl>
      </div>
      <div>
        <h3>Varaktighetskurva</h3>
        <div class="chart" id="dc"></div>
        <p class="sub" style="font-size:12px">Källa: ${s.varaktighet.kalla}</p>
      </div>
      <div>
        <h3>Vad bidrar mest till osäkerheten?</h3>
        <div class="chart" id="sens"></div>
        <p class="sub" style="font-size:12px">Andel av variansen i utfallet för ${s.mc.kanslighet_avser} som försvinner om parametern vore känd exakt (normerad till 100 %).</p>
      </div>
    </div>`;
  el.querySelector(".close").onclick = () => { el.hidden = true; clearReach(); };
  if (s.varaktighet.Q.length) drawDurationCurve(document.getElementById("dc"), s);
  else document.getElementById("dc").innerHTML = `<p class="empty">Inget flöde för den här anläggningen.</p>`;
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
  const xs = s.varaktighet.overskridande_pct, ys = s.varaktighet.Q;
  const yMax = Math.max(...ys) * 1.05;
  const X = p => m.l + (p / 100) * (W - m.l - m.r);
  const Y = q => H - m.b - (q / yMax) * (H - m.t - m.b);
  const ticks = niceTicks(yMax, 4);
  const path = xs.map((p, i) => `${i ? "L" : "M"}${X(p).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");
  const acc = resolve("var(--accent)");
  const mark = (p, q, lbl) => `<circle cx="${X(p)}" cy="${Y(q)}" r="4" fill="${acc}" stroke="${resolve("var(--surface)")}" stroke-width="2"/>
    <text x="${X(p) - 6}" y="${Y(q) - 8}" text-anchor="end" style="fill:var(--ink)">${lbl} = ${fmt(q, 0)}</text>`;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Varaktighetskurva för ${s.namn}">
    ${ticks.map(t => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${m.l - 6}" y="${Y(t) + 4}" text-anchor="end">${fmt(t, 0)}</text>`).join("")}
    <line class="axis" x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}"/>
    ${[0, 25, 50, 75, 100].map(p => `<text x="${X(p)}" y="${H - m.b + 16}" text-anchor="middle">${p}</text>`).join("")}
    <text x="${(m.l + W - m.r) / 2}" y="${H - 4}" text-anchor="middle">Andel av tiden flödet överskrids (%)</text>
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
    tip.textContent = `Överskrids ${xs[i]} % av tiden: ${fmt(ys[i], 0)} m³/s`;
  });
  svg.addEventListener("mouseleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); });
}

function drawSensitivity(host, s) {
  const entries = Object.entries(s.mc.kanslighet).sort((a, b) => b[1] - a[1]);
  if (!entries.length) { host.innerHTML = `<p class="empty">Inte beräknad.</p>`; return; }
  if (entries.every(([, v]) => v === 0)) {
    host.innerHTML = `<p class="empty">Ingen osäkerhet kvar: alla dragningar ger samma utfall (P = ${fmt(s.mc.P_lamplig)}).</p>`;
    return;
  }
  const W = 360, rowH = 30, m = { l: 150, r: 44 }, H = entries.length * rowH + 8;
  const acc = resolve("var(--accent)");
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Känslighet per parameter">
    <line class="axis" x1="${m.l}" x2="${m.l}" y1="0" y2="${H}"/>
    ${entries.map(([p, v], i) => {
      const y = 4 + i * rowH, w = Math.max(1, v * (W - m.l - m.r));
      return `<g><title>${PARAM_NAMN[p]}: ${fmt(v * 100, 0)} %</title>
        <text x="${m.l - 8}" y="${y + 15}" text-anchor="end" style="fill:var(--ink)">${PARAM_NAMN[p].replace(/ \(.*\)/, "")}</text>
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

// ------------------------------------------------------------------ utloppssträcka på kartan
// Klick på kartan medan ett kraftverk är valt: visa koordinat att lägga in som manuellt utlopp.
let pickSite = null;
function enablePick() {
  map.on("click", e => {
    if (!pickSite) return;
    const lat = e.latlng.lat.toFixed(5), lon = e.latlng.lng.toFixed(5);
    const row = `${pickSite.jrc_id},${lat},${lon},kontrollerat på satellitbild`;
    L.popup().setLatLng(e.latlng).setContent(
      `<b>Nytt utlopp för ${pickSite.namn}?</b><br>Lägg raden i <code>data/utlopp_manuellt.csv</code> och kör om pipelinen:<br>
       <code style="user-select:all">${row}</code><br><button class="close" style="float:none;margin-top:6px">Kopiera</button>`).openOn(map);
    setTimeout(() => {
      const b = document.querySelector(".leaflet-popup-content button");
      if (b) b.onclick = () => navigator.clipboard.writeText(row).then(() => { b.textContent = "Kopierad"; });
    });
  });
}

function clearReach() {
  pickSite = null;
  if (reachLayer) { map.removeLayer(reachLayer); reachLayer = null; }
  if (reachLegend) { map.removeControl(reachLegend); reachLegend = null; }
}

// Buffrar mittlinjen med halva SWORD-bredden i varje nod -> polygon för fåran.
function reachPolygon(pts) {
  if (pts.length < 2) return null;
  const left = [], right = [];
  pts.forEach((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const kx = 111320 * Math.cos(p[0] * Math.PI / 180), ky = 111320;
    let dx = (b[1] - a[1]) * kx, dy = (b[0] - a[0]) * ky;
    const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
    const h = Math.max(p[2], 10) / 2;              // halva bredden i meter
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
    { color: "#ffffff", weight: 2, dashArray: "2 6", opacity: 0.9 }).bindTooltip("Vidare nedströms (3 km)"));
  if (g.fore.length > 1) layers.push(L.polyline(g.fore, { color: "#ffffff", weight: 2, dashArray: "8 6" })
    .bindTooltip("Från SWORD-punkten förbi kraftverkets damm till utloppet"));
  const poly = reachPolygon(g.window);
  if (poly) layers.push(L.polygon(poly, { color: warn, weight: 2, fillColor: warn, fillOpacity: 0.3 })
    .bindTooltip(`Bedömd sträcka: 1 km nedströms utloppet, bredd ${fmt(s.B, 0)} m (SWORD, median)`));
  layers.push(L.polyline(g.window.map(ll), { color: warn, weight: 2 }));
  layers.push(L.circleMarker(g.jrc, { radius: 6, color: "#ffffff", weight: 2, fillOpacity: 0 })
    .bindTooltip("JRC-koordinat (station/damm)"));
  layers.push(L.circleMarker(ll(g.window[0]), { radius: 7, color: "#191919", weight: 2, fillColor: warn, fillOpacity: 1 })
    .bindTooltip(`<b>${s.namn}</b> – utlopp enligt SWORD`));
  layers.push(L.circleMarker(ll(g.window[g.window.length - 1]), { radius: 5, color: "#191919", weight: 2, fillColor: "#ffffff", fillOpacity: 1 })
    .bindTooltip("1 km nedströms"));
  reachLayer = L.layerGroup(layers).addTo(map);
  pickSite = s;
  reachLegend = L.control({ position: "bottomright" });
  reachLegend.onAdd = () => {
    const d = L.DomUtil.create("div", "legend reach-legend");
    d.innerHTML = `<b>${s.namn}</b>
      <div><span class="sw" style="background:${warn}"></span>1 km bedömd sträcka (bredd ur SWORD)</div>
      <div><span class="ln"></span>Förbi dammen till utloppet</div>
      <div><span class="ln dot"></span>Vidare nedströms</div>
      <div><span class="dot out" style="border-color:#fff"></span>JRC-koordinat</div>
      <div class="sub">Utlopp: ${s.utlopp_kalla || "–"}.${s.sword_opalitlig === "1" ? " SWORD märker sträckan som opålitlig." : ""}
      Ligger det fel? Klicka på det verkliga utloppet i bilden för att få en rad till data/utlopp_manuellt.csv.</div>`;
    return d;
  };
  reachLegend.addTo(map);
  if (!map.hasLayer(baseLayers["Satellit"])) {
    map.removeLayer(baseLayers["Karta"]);
    map.addLayer(baseLayers["Satellit"]);
  }
  map.fitBounds(L.latLngBounds([...g.fore, ...g.window.map(ll), g.jrc]).pad(0.3), { maxZoom: 16 });
}
