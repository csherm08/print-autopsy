"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pad = (n) => String(n).padStart(5, "0");
const frameUrl = (id, n) => `/media/${id}/${pad(n)}.jpg`;

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const STATUS_LABEL = { failed: "Failed", cancelled: "Cancelled", finished: "Finished", printing: "Printing", unknown: "Unknown" };
const TYPE_LABEL = {
  spaghetti: "Spaghetti",
  bed_adhesion_or_warping: "Bed adhesion / warping",
  layer_shift: "Layer shift",
  under_extrusion_or_clog: "Under-extrusion / clog",
  nozzle_blob: "Nozzle blob",
  support_failure: "Support failure",
  part_knocked_loose: "Part knocked loose",
  filament_feed_or_runout: "Filament feed / runout",
  surface_quality: "Surface quality",
  other: "Other",
};
const OUTCOME_LABEL = {
  failure_visible: "Failure visible",
  failure_suspected: "Failure suspected",
  no_failure_visible: "No failure visible",
  inconclusive: "Inconclusive",
};

function when(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay ? `Today ${time}` : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

function progress(p) {
  if (!p.total_layers) return "";
  return `layer ${p.layer} of ${p.total_layers}`;
}

/* ---------- header: printer status and setup notices ---------- */

let status = null;
let filter = localStorage.getItem("filter") || "problems";

async function refreshStatus() {
  try {
    status = await api("/api/status");
  } catch {
    status = null;
  }
  const el = $("#printer");
  if (!status) {
    el.innerHTML = `<span class="dot off"></span><span>Dashboard server is not responding</span>`;
    return;
  }
  if (!status.configured) {
    el.innerHTML = `<span class="dot"></span><span>No printer set up</span>`;
  } else if (!status.connected) {
    el.innerHTML = `<span class="dot off"></span><span>${esc(status.error || "Connecting to printer")}</span>`;
  } else if (status.name) {
    const state = status.state === "PAUSE" ? "Paused" : status.state === "PREPARE" ? "Preparing" : "Printing";
    el.innerHTML = `<span class="dot on"></span><span class="job">${state}: ${esc(status.name)}</span>
      <span class="bar"><i style="width:${Math.min(100, status.percent)}%"></i></span>
      <span>${status.percent}%${status.totalLayers ? ` · layer ${status.layer}/${status.totalLayers}` : ""}</span>`;
  } else {
    el.innerHTML = `<span class="dot on"></span><span>Printer connected, idle</span>`;
  }

  const notices = [];
  if (!status.configured) {
    notices.push(`<span><b>Connect your printer.</b> Add its IP address and access code to start recording prints.</span><button class="btn" data-open-settings>Open settings</button>`);
  } else if (status.connected && !status.liveview) {
    notices.push(`<span><b>The printer's camera stream is off, so prints are not being photographed.</b> On the printer's screen, open Settings and turn on <b>LAN Only Liveview</b>. Recording starts by itself once it is on.</span>`);
  } else if (status.connected && status.captureError) {
    notices.push(`<span><b>Could not grab the last camera frame.</b> ${esc(status.captureError)}</span>`);
  }
  if (!status.hasApiKey) {
    notices.push(`<span><b>Add an Anthropic API key</b> to get AI breakdowns. Frames are still recorded without one.</span><button class="btn" data-open-settings>Open settings</button>`);
  }
  $("#notices").innerHTML = notices.map((n) => `<div class="notice">${n}</div>`).join("");
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-settings]")) openSettings();
  const close = e.target.closest("[data-close]");
  if (close) close.closest("dialog").close();
});

/* ---------- list ---------- */

function card(p) {
  const shot = p.thumb
    ? `<div class="shot" style="background-image:url('${frameUrl(p.id, p.thumb)}')"></div>`
    : `<div class="shot">${esc(p.stage === "extracting" || p.stage === "fetching" ? "Preparing frames" : p.status === "printing" ? "Waiting for the first frame" : "No frames")}</div>`;
  let verdict;
  if (p.headline) verdict = esc(p.headline);
  else if (p.analysis_status === "running" || p.analysis_status === "queued") verdict = `<span class="muted">AI is looking at the frames</span>`;
  else if (p.analysis_status === "error") verdict = `<span class="muted">AI breakdown failed: ${esc(p.analysis_error)}</span>`;
  else if (p.status === "printing") verdict = `<span class="muted">Recording, ${p.frame_count} frame${p.frame_count === 1 ? "" : "s"} so far</span>`;
  else if (!p.frame_count) verdict = `<span class="muted">${esc(p.stage_note || "No frames recorded")}</span>`;
  else verdict = `<span class="muted">Not analyzed yet</span>`;
  return `<a class="card" href="#/print/${p.id}">
    ${shot}
    <div class="body">
      <h3>${esc(p.name)}</h3>
      <div class="meta"><span class="badge ${p.status}">${STATUS_LABEL[p.status]}</span><span>${esc(when(p.ended_at || p.started_at))}</span>${p.status !== "finished" && p.total_layers ? `<span>${esc(progress(p))}</span>` : ""}</div>
      <div class="verdict">${verdict}</div>
    </div>
  </a>`;
}

let listSig = "";

async function renderList() {
  let prints;
  try {
    prints = await api("/api/prints");
  } catch (e) {
    view.innerHTML = `<div class="empty"><h2>Could not load prints</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  if (route().name !== "list") return;
  // Skip the redraw when nothing changed, so polling never disturbs the page.
  const sig = filter + JSON.stringify(prints);
  if (sig === listSig && view.querySelector(".toolbar")) return;
  listSig = sig;
  const problems = prints.filter((p) => p.status === "failed" || p.status === "cancelled" || p.status === "printing");
  const shown = filter === "problems" ? problems : prints;
  const tabs = `<div class="toolbar"><div class="tabs">
      <button data-filter="problems" class="${filter === "problems" ? "on" : ""}">Problem prints (${problems.filter((p) => p.status !== "printing").length})</button>
      <button data-filter="all" class="${filter === "all" ? "on" : ""}">All prints (${prints.length})</button>
    </div></div>`;
  let body;
  if (shown.length) {
    body = `<div class="grid">${shown.map(card).join("")}</div>`;
  } else if (prints.length) {
    body = `<div class="empty"><h2>No problem prints</h2><p>Failed and cancelled prints show up here with their frames and an AI breakdown.</p></div>`;
  } else {
    body = `<div class="empty"><h2>No prints recorded yet</h2><p>Leave this running while you print. Each print is photographed layer by layer, and failed or cancelled ones get an AI breakdown.<br>You can also upload a timelapse video to try it now.</p></div>`;
  }
  view.innerHTML = tabs + body;
}

view.addEventListener("click", (e) => {
  const tab = e.target.closest("[data-filter]");
  if (tab) {
    filter = tab.dataset.filter;
    localStorage.setItem("filter", filter);
    renderList();
  }
});

/* ---------- detail ---------- */

const detail = { id: null, data: null, frame: 1, playing: null, sig: "", follow: false, gcLayer: null, gcTimer: null };
const gcCache = new Map();

function stopPlaying() {
  const was = detail.playing;
  clearInterval(detail.playing);
  detail.playing = null;
  const b = $("#play");
  if (b) b.textContent = "Play";
  if (was) updateGcode();
}

/* G-code for the layer the current frame belongs to. */

function frameLayer() {
  const d = detail.data;
  const m = d && d.frames.find((f) => f.n === detail.frame);
  return m && m.layer ? m : null;
}

function updateGcode(layerOverride) {
  const box = $("#gc");
  if (!box) return;
  const m = frameLayer();
  detail.gcLayer = layerOverride || (m ? m.layer : null);
  const n = detail.gcLayer;
  $("#gc-title").textContent = n ? `for layer ${n}` : "";
  const body = $("#gc-body");
  if (!n) {
    body.innerHTML = `<p class="muted small">This frame has no layer number, so its G-code cannot be looked up.</p>`;
    return;
  }
  // Loading waits until the panel is open and scrubbing or playback has settled.
  if (!box.open || detail.playing) return;
  clearTimeout(detail.gcTimer);
  const key = `${detail.id}:${n}`;
  if (gcCache.has(key)) return renderGcode(gcCache.get(key));
  detail.gcTimer = setTimeout(async () => {
    try {
      const layer = await api(`/api/prints/${detail.id}/gcode/layer/${n}`);
      if (gcCache.size > 40) gcCache.delete(gcCache.keys().next().value);
      gcCache.set(key, layer);
      if (detail.gcLayer === n && `${detail.id}:${n}` === key) renderGcode(layer);
    } catch (e) {
      body.innerHTML = `<p class="muted small">${esc(e.message)}</p>`;
    }
  }, 180);
}

function renderGcode(l) {
  const body = $("#gc-body");
  if (!body) return;
  const m = frameLayer();
  const own = m && m.layer === l.n;
  const feats = Object.entries(l.feat).sort((a, b) => b[1] - a[1]);
  const stats = [
    l.z != null ? `z ${l.z} mm` : "",
    `${l.time}s of motion`,
    `${l.ext} mm extruded`,
    l.vmin != null ? `${l.vmin}-${l.vmax} mm/s` : "",
    l.fan != null ? `fan ${l.fan}%` : "",
    l.temp != null ? `nozzle set ${l.temp}°` : "",
    l.swaps ? `${l.swaps} filament swap${l.swaps > 1 ? "s" : ""}` : "",
    l.retracts ? `${l.retracts} retractions` : "",
  ].filter(Boolean).join(" · ");
  let anchor = 0;
  const lines = l.text.split("\n");
  const html = lines.map((line) => {
    if (line.charCodeAt(0) !== 59) return esc(line);
    const feature = /^; ?(?:FEATURE|TYPE): ?(.+)$/.exec(line);
    return feature ? `<b class="gf" data-feat="${esc(feature[1].trim())}" id="gf-${anchor++}">${esc(line)}</b>` : `<i>${esc(line)}</i>`;
  }).join("\n");
  const note = !own
    ? `Showing layer ${l.n}, not this frame's layer.`
    : m.layerApprox
      ? "The layer number for this frame is an estimate, so this may be a layer or two off."
      : m.n === detail.data.frame_count && detail.data.status !== "printing"
        ? `Taken when the print ended, during layer ${l.n}.`
        : `Taken as layer ${l.n} began, so the picture shows layer ${l.prev ?? l.n} finished and this is what prints next.`;
  body.innerHTML = `
    <div class="gc-nav">
      <button class="btn" data-gc-layer="${l.prev ?? ""}" ${l.prev ? "" : "disabled"}>&larr; Layer ${l.prev ?? ""}</button>
      <span class="muted small">Layer ${l.n} of ${l.totalLayers} · ${lines.length.toLocaleString()} lines</span>
      <button class="btn" data-gc-layer="${l.next ?? ""}" ${l.next ? "" : "disabled"}>Layer ${l.next ?? ""} &rarr;</button>
    </div>
    <p class="muted small">${esc(note)}</p>
    <p class="small">${esc(stats)}</p>
    <div class="gc-feats">${feats.map(([k, v]) => `<button class="chip" data-gc-feat="${esc(k)}">${esc(k)} ${v} mm</button>`).join("")}</div>
    <pre class="gc-code" tabindex="0">${html}</pre>`;
}

function showFrame(n) {
  const d = detail.data;
  if (!d || !d.frame_count) return;
  detail.frame = Math.min(Math.max(1, n), d.frame_count);
  // Stay on the newest frame of a print in progress unless the user scrubbed back.
  detail.follow = d.status === "printing" && detail.frame === d.frame_count;
  const img = $("#frame");
  if (img) img.src = frameUrl(d.id, detail.frame);
  const slider = $("#slider");
  if (slider) slider.value = detail.frame;
  const m = d.frames.find((f) => f.n === detail.frame);
  const bits = [`<b>Frame ${detail.frame}</b> of ${d.frame_count}`];
  if (m && m.layer) bits.push(`${m.layerApprox ? "about layer" : "layer"} ${m.layer}${d.total_layers ? ` of ${d.total_layers}` : ""}`);
  if (m && m.nozzle) bits.push(`nozzle ${m.nozzle}°`);
  if (m && m.nozzles && m.nozzles.length) bits.push(`nozzles ${m.nozzles.map((n) => `${n[0]}°`).join(" / ")}`);
  if (m && m.bed) bits.push(`bed ${m.bed}°`);
  if (m && m.t) bits.push(new Date(m.t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  const cap = $("#caption");
  if (cap) cap.innerHTML = bits.join(" · ");
  updateGcode();
}

function marks(d) {
  if (d.frame_count < 2) return "";
  const pos = (n) => ((n - 1) / (d.frame_count - 1)) * 100;
  const a = d.analysis;
  const notes = new Set(a ? a.timeline.map((t) => t.frame) : []);
  let html = d.ai_frames.filter((n) => !notes.has(n)).map((n) => `<i style="left:${pos(n)}%"></i>`).join("");
  html += [...notes].map((n) => `<i class="note" style="left:${pos(n)}%"></i>`).join("");
  if (a && a.first_problem_frame) html += `<i class="first" style="left:${pos(a.first_problem_frame)}%"></i>`;
  return html;
}

function analysisPanel(d) {
  const s = d.analysis_status;
  const a = d.analysis;
  if (s === "queued" || s === "running") {
    return `<section class="panel"><h2>AI breakdown</h2><div class="working"><span class="spin"></span><span>${s === "queued" ? "Queued" : "Looking through the frames. This takes a minute or two."}</span></div></section>`;
  }
  if (!a) {
    const can = d.frame_count > 0 && d.status !== "printing";
    const why = s === "error"
      ? `<p class="error">${esc(d.analysis_error)}</p>`
      : d.status === "printing"
        ? `<p class="muted">Available once the print ends.</p>`
        : !d.frame_count
          ? `<p class="muted">There are no frames to look at.</p>`
          : `<p class="muted">This print has not been analyzed.${status && !status.hasApiKey ? " Add an Anthropic API key in Settings first." : ""}</p>`;
    return `<section class="panel"><h2>AI breakdown</h2>${why}${can ? `<button class="btn primary" data-analyze>${s === "error" ? "Try again" : "Analyze with AI"}</button>` : ""}</section>`;
  }
  const first = a.first_problem_frame;
  const fm = first ? d.frames.find((f) => f.n === first) : null;
  const tags = [
    `<span class="chip">${esc(OUTCOME_LABEL[a.outcome] || a.outcome)}</span>`,
    a.failure_type !== "none" ? `<span class="chip">${esc(TYPE_LABEL[a.failure_type] || a.failure_type)}</span>` : "",
    `<span class="chip">${esc(a.confidence)} confidence</span>`,
  ].join("");
  return `<section class="panel">
    <h2>AI breakdown</h2>
    <div class="headline">${esc(a.headline)}</div>
    <div class="tags">${tags}</div>
    <p>${esc(a.summary)}</p>
    ${first ? `<button class="jump" data-frame="${first}">First visible at frame ${first}${fm && fm.layer ? ` (${fm.layerApprox ? "about " : ""}layer ${fm.layer})` : ""}. Show it</button>` : ""}
    ${a.likely_causes.length ? `<h3>Likely causes</h3><ul class="causes">${a.likely_causes.map((c) => `<li><div class="c"><span>${esc(c.cause)}</span><span class="chip ${esc(c.likelihood)}">${esc(c.likelihood)}</span></div><div class="e">${esc(c.evidence)}</div></li>`).join("")}</ul>` : ""}
    ${a.fixes.length ? `<h3>What to change</h3><ol class="fixes">${a.fixes.map((f) => `<li>${esc(f)}</li>`).join("")}</ol>` : ""}
    ${a.timeline.length ? `<h3>What the frames show</h3><ul class="timeline">${a.timeline.map((t) => `<li><button data-frame="${t.frame}"><span class="f">${t.frame}</span><span class="o">${esc(t.observation)}</span></button></li>`).join("")}</ul>` : ""}
    ${a.caveats ? `<div class="caveat">${esc(a.caveats)}</div>` : ""}
    ${d.analysis_inputs.note ? `<div class="caveat">${esc(d.analysis_inputs.note)}</div>` : ""}
    <div class="foot"><span>${esc(d.analysis_model)} looked at ${d.ai_frames.length} of ${d.frame_count} frames${
      d.analysis_inputs.raw_layers
        ? `, the slicer settings, all ${d.gcode ? d.gcode.layers : ""} layers in summary, and the raw G-code for layers ${d.analysis_inputs.raw_layers[0]} to ${d.analysis_inputs.raw_layers[1]}`
        : d.analysis_inputs.gcode ? ", the slicer settings and a summary of every layer" : ""
    }</span><button class="btn" data-analyze>Run again</button></div>
  </section>`;
}

function factsPanel(d) {
  const c = d.context || {};
  const rows = [
    ["Result", STATUS_LABEL[d.status]],
    d.total_layers ? ["Reached", `${progress(d)} (${d.percent}%)`] : null,
    ["Started", when(d.started_at)],
    d.ended_at && d.source === "live" ? ["Ended", when(d.ended_at)] : null,
    ["Frames from", { live: "Live camera, one per layer", timelapse: "Printer timelapse", upload: "Uploaded video" }[d.source]],
    c.print_error ? ["Error code", c.print_error] : null,
    c.fail_reason ? ["Fail reason", c.fail_reason] : null,
    c.hms && c.hms.length ? ["Health codes", c.hms.join(", ")] : null,
    c.nozzle_diameter ? ["Nozzle", `${c.nozzle_diameter} mm`] : null,
    c.bed != null ? ["Temps at end", `${c.nozzles && c.nozzles.length ? `nozzles ${c.nozzles.map((n) => `${n[0]}°`).join(" / ")}` : `nozzle ${c.nozzle}°`}, bed ${c.bed}°${c.chamber_temp != null ? `, chamber ${c.chamber_temp}°` : ""}`] : null,
  ].filter(Boolean);
  return `<section class="panel"><h2>Printer data</h2><dl class="facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl></section>`;
}

function gcodePanel(d) {
  const g = d.gcode;
  const attach = `<label class="btn file">${g ? "Replace file" : "Attach G-code"}<input type="file" accept=".gcode,.3mf" data-gcode hidden></label>`;
  if (!g) {
    return `<section class="panel"><h2>Sliced file</h2>
      <p class="muted">No G-code is attached to this print. It is picked up automatically when the print is sent from Bambu Studio or OrcaSlicer on this computer. You can also attach the .gcode or .3mf by hand.</p>
      ${attach}<p class="error" id="gcode-error"></p></section>`;
  }
  const rows = [
    ["File", `${g.name} (${g.sizeMb} MB, ${g.layers} layers)`],
    g.slicer ? ["Slicer", g.slicer] : null,
    g.estimatedTime ? ["Estimated time", g.estimatedTime] : null,
    g.filament ? ["Filament", g.filament] : null,
    g.nozzleTemp ? ["Nozzle temp", `${g.nozzleTemp}°`] : null,
    g.bedType ? ["Plate", g.bedType] : null,
    g.layerHeight ? ["Layer height", `${g.layerHeight} mm`] : null,
    g.walls ? ["Walls / infill", `${g.walls} / ${g.infill}`] : null,
    g.supports ? ["Supports", g.supports] : null,
    g.brim ? ["Brim", g.brim] : null,
  ].filter(Boolean);
  const stale = d.analysis && !d.analysis_inputs.gcode;
  return `<section class="panel"><h2>Sliced file</h2>
    ${g.hasPlateImage ? `<img class="plate" src="/media/${d.id}/plate.png" alt="Slicer preview of the plate">` : ""}
    <dl class="facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
    <p class="muted small">${esc(g.origin)}</p>
    ${stale ? `<p class="muted small">The AI breakdown above was made without this file. Run it again to include it.</p>` : ""}
    ${attach}<p class="error" id="gcode-error"></p></section>`;
}

function renderDetail(d) {
  const hasFrames = d.frame_count > 0;
  const stageMsg = d.stage === "extracting" ? "Splitting the video into frames"
    : d.stage === "fetching" ? "Waiting for the printer to save its timelapse"
    : d.stage === "error" ? `Could not read the video: ${d.stage_note}`
    : d.status === "printing" ? "Waiting for the first frame of this print"
    : d.stage_note || "No frames were recorded for this print.";
  view.innerHTML = `
    <a class="back" href="#/">&larr; All prints</a>
    <div class="head">
      <div>
        <h1>${esc(d.name)}</h1>
        <div class="meta"><span class="badge ${d.status}">${STATUS_LABEL[d.status]}</span><span>${esc(when(d.ended_at || d.started_at))}</span>${d.total_layers ? `<span>${esc(progress(d))}</span>` : ""}</div>
      </div>
      ${d.status === "printing" ? "" : `<button class="btn danger" data-delete>Delete</button>`}
    </div>
    <div class="detail">
      <section class="viewer">
        <div class="stage">${hasFrames ? `<img id="frame" alt="Camera frame of the print">` : `<p>${esc(stageMsg)}</p>`}</div>
        ${hasFrames ? `<div class="controls">
          <div class="scrub"><div class="marks">${marks(d)}</div><input id="slider" type="range" min="1" max="${d.frame_count}" step="1" aria-label="Frame"></div>
          <div class="transport">
            <button class="btn" id="prev" aria-label="Previous frame">&larr;</button>
            <button class="btn" id="play">Play</button>
            <button class="btn" id="next" aria-label="Next frame">&rarr;</button>
            <span class="caption" id="caption"></span>
          </div>
          ${d.gcode ? `<details class="gc" id="gc"${localStorage.getItem("gcOpen") === "1" ? " open" : ""}><summary>G-code <span id="gc-title"></span></summary><div id="gc-body"></div></details>` : ""}
          ${d.analysis ? `<div class="legend"><span><i></i>Shown to the AI</span><span><i class="note"></i>AI noted something</span>${d.analysis.first_problem_frame ? `<span><i class="first"></i>First sign of the problem</span>` : ""}</div>` : ""}
        </div>` : ""}
      </section>
      <div class="side">${analysisPanel(d)}${gcodePanel(d)}${factsPanel(d)}</div>
    </div>`;
  const gc = $("#gc");
  if (gc) gc.addEventListener("toggle", () => {
    localStorage.setItem("gcOpen", gc.open ? "1" : "0");
    if (gc.open) updateGcode();
  });
  if (hasFrames) showFrame(detail.frame);
}

async function loadDetail(id, fresh) {
  let d;
  try {
    d = await api(`/api/prints/${id}`);
  } catch (e) {
    if (fresh) view.innerHTML = `<a class="back" href="#/">&larr; All prints</a><div class="empty"><h2>Print not found</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  const r = route();
  if (r.name !== "detail" || r.id !== id) return;
  const sig = [d.status, d.stage, d.frame_count, d.analysis_status, d.analyzed_at, d.gcode && d.gcode.name + d.gcode.sizeMb].join("|");
  if (fresh) {
    detail.id = id;
    stopPlaying();
    // Open on the moment it went wrong when the AI found one, otherwise on the final state.
    detail.frame = (d.analysis && d.analysis.first_problem_frame) || d.frame_count || 1;
    detail.follow = d.status === "printing";
  } else if (sig === detail.sig) {
    return;
  } else if (detail.follow) {
    detail.frame = d.frame_count;
  }
  detail.data = d;
  detail.sig = sig;
  const wasPlaying = Boolean(detail.playing);
  stopPlaying();
  renderDetail(d);
  if (wasPlaying) togglePlay();
}

function togglePlay() {
  const d = detail.data;
  if (!d || d.frame_count < 2) return;
  if (detail.playing) return stopPlaying();
  if (detail.frame >= d.frame_count) showFrame(1);
  $("#play").textContent = "Pause";
  detail.playing = setInterval(() => {
    if (detail.frame >= detail.data.frame_count) return stopPlaying();
    showFrame(detail.frame + 1);
  }, 120);
}

view.addEventListener("change", async (e) => {
  if (!e.target.matches("[data-gcode]") || !e.target.files[0]) return;
  const body = new FormData();
  body.append("file", e.target.files[0]);
  const label = e.target.closest("label");
  label.firstChild.textContent = "Reading file";
  try {
    await api(`/api/prints/${detail.id}/gcode`, { method: "POST", body });
    loadDetail(detail.id, false);
  } catch (err) {
    label.firstChild.textContent = "Attach G-code";
    $("#gcode-error").textContent = err.message;
  }
});

view.addEventListener("input", (e) => {
  if (e.target.id === "slider") {
    stopPlaying();
    showFrame(Number(e.target.value));
  }
});

view.addEventListener("click", async (e) => {
  const t = e.target;
  if (t.id === "prev") return stopPlaying(), showFrame(detail.frame - 1);
  if (t.id === "next") return stopPlaying(), showFrame(detail.frame + 1);
  if (t.id === "play") return togglePlay();
  const gcLayer = t.closest("[data-gc-layer]");
  if (gcLayer) return updateGcode(Number(gcLayer.dataset.gcLayer));
  const gcFeat = t.closest("[data-gc-feat]");
  if (gcFeat) {
    // Cycle through each place this feature starts within the layer.
    const hits = [...view.querySelectorAll(".gf")].filter((el) => el.dataset.feat === gcFeat.dataset.gcFeat);
    const i = (Number(gcFeat.dataset.i ?? -1) + 1) % hits.length;
    gcFeat.dataset.i = i;
    const pre = $(".gc-code");
    if (hits[i]) pre.scrollTop = hits[i].offsetTop - pre.offsetTop - 8;
    return;
  }
  const jump = t.closest("[data-frame]");
  if (jump) {
    stopPlaying();
    showFrame(Number(jump.dataset.frame));
    $(".viewer").scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  if (t.closest("[data-analyze]")) {
    t.closest("[data-analyze]").disabled = true;
    try {
      await api(`/api/prints/${detail.id}/analyze`, { method: "POST" });
    } catch (err) {
      alertInline(err.message);
    }
    return loadDetail(detail.id, false);
  }
  if (t.closest("[data-delete]")) {
    const btn = t.closest("[data-delete]");
    // Two-step delete without a blocking browser dialog.
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.textContent = "Click again to delete";
      setTimeout(() => btn.isConnected && ((btn.dataset.armed = ""), (btn.textContent = "Delete")), 4000);
      return;
    }
    try {
      await api(`/api/prints/${detail.id}`, { method: "DELETE" });
      location.hash = "#/";
    } catch (err) {
      alertInline(err.message);
    }
  }
});

function alertInline(msg) {
  const panel = $(".side .panel");
  if (panel) panel.insertAdjacentHTML("beforeend", `<p class="error">${esc(msg)}</p>`);
}

document.addEventListener("keydown", (e) => {
  if (route().name !== "detail" || e.target.closest("input, select, textarea, dialog, pre")) return;
  if (e.key === "ArrowLeft") (stopPlaying(), showFrame(detail.frame - 1), e.preventDefault());
  else if (e.key === "ArrowRight") (stopPlaying(), showFrame(detail.frame + 1), e.preventDefault());
  else if (e.key === " " && !e.target.closest("button, a")) (togglePlay(), e.preventDefault());
});

/* ---------- settings and upload ---------- */

async function openSettings() {
  const f = $("#form-settings");
  $("#settings-error").textContent = "";
  $("#scan-result").textContent = "";
  try {
    const s = await api("/api/settings");
    f.printerIp.value = s.printerIp;
    f.accessCode.value = "";
    f.accessCode.placeholder = s.hasAccessCode ? "Saved. Type to replace" : "8 characters";
    f.anthropicApiKey.value = "";
    f.anthropicApiKey.placeholder = s.apiKeyFromEnv ? "Using the key from your environment" : s.hasApiKey ? "Saved. Type to replace" : "sk-ant-...";
    f.analyzeMode.value = s.analyzeMode;
    f.model.value = s.model;
    f.gcodeDetail.value = s.gcodeDetail;
  } catch (e) {
    $("#settings-error").textContent = e.message;
  }
  $("#dlg-settings").showModal();
}

$("#btn-settings").addEventListener("click", openSettings);

$("#btn-scan").addEventListener("click", async () => {
  const out = $("#scan-result");
  out.textContent = "Searching your network";
  try {
    const hits = await api("/api/scan", { method: "POST" });
    if (!hits.length) out.textContent = "No printer found. Check that it is on and on the same network.";
    else {
      $("#form-settings").printerIp.value = hits[0].ip;
      out.textContent = hits.length === 1 ? `Found a printer at ${hits[0].ip}` : `Found ${hits.length}: ${hits.map((h) => h.ip).join(", ")}. Using the first.`;
    }
  } catch (e) {
    out.textContent = e.message;
  }
});

$("#form-settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        printerIp: f.printerIp.value,
        accessCode: f.accessCode.value,
        anthropicApiKey: f.anthropicApiKey.value,
        analyzeMode: f.analyzeMode.value,
        model: f.model.value,
        gcodeDetail: f.gcodeDetail.value,
      }),
    });
    $("#dlg-settings").close();
    refreshStatus();
  } catch (err) {
    $("#settings-error").textContent = err.message;
  }
});

$("#btn-upload").addEventListener("click", () => {
  $("#form-upload").reset();
  $("#upload-error").textContent = "";
  $("#dlg-upload").showModal();
});

$("#form-upload").addEventListener("submit", async (e) => {
  e.preventDefault();
  const submit = e.target.querySelector("[type=submit]");
  submit.disabled = true;
  submit.textContent = "Uploading";
  try {
    const { id } = await api("/api/upload", { method: "POST", body: new FormData(e.target) });
    $("#dlg-upload").close();
    location.hash = `#/print/${id}`;
  } catch (err) {
    $("#upload-error").textContent = err.message;
  } finally {
    submit.disabled = false;
    submit.textContent = "Upload";
  }
});

/* ---------- routing and polling ---------- */

function route() {
  const m = /^#\/print\/(\d+)$/.exec(location.hash);
  return m ? { name: "detail", id: Number(m[1]) } : { name: "list" };
}

function navigate() {
  stopPlaying();
  const r = route();
  window.scrollTo(0, 0);
  if (r.name === "detail") {
    detail.sig = "";
    loadDetail(r.id, true);
  } else {
    detail.id = null;
    renderList();
  }
}

window.addEventListener("hashchange", navigate);
setInterval(() => {
  if (document.hidden) return;
  refreshStatus();
  const r = route();
  if (r.name === "list") renderList();
  else loadDetail(r.id, false);
}, 4000);

refreshStatus().then(navigate);
