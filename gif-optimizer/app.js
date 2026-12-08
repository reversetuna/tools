// GIF Optimizer. Everything runs in the browser.
//   Gifsicle (WebAssembly) makes the smaller GIFs.
//   gifuct-js decodes the frames, WebCodecs encodes them, and webm-muxer writes the WebM file.
import gifsicle from "./vendor/gifsicle.min.js";
import { parseGIF, decompressFrames } from "./vendor/gifuct.mjs";
import { Muxer, ArrayBufferTarget } from "./vendor/webm-muxer.mjs";

// The previews made automatically for every GIF.
const PRESETS = [
  { title: "Lossless", settings: { level: "-O3", lossy: 0, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "Light Lossy", settings: { level: "-O3", lossy: 30, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "Medium Lossy", settings: { level: "-O3", lossy: 80, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "Heavy Lossy", settings: { level: "-O3", lossy: 200, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "64 Colors", settings: { level: "-O3", lossy: 80, colors: 64, method: "", dither: "", scale: 100 } },
  { title: "Half Size", settings: { level: "-O3", lossy: 80, colors: 0, method: "", dither: "", scale: 50 } }
];

// VP9 quantizer per quality name (lower is better quality), and bits per pixel for the fallback.
const WEBM_QUALITY = {
  high: { quantizer: 20, bpp: 0.12 },
  medium: { quantizer: 34, bpp: 0.06 },
  low: { quantizer: 50, bpp: 0.03 }
};

const $ = (id) => document.getElementById(id);
const state = { run: 0, file: null, bytes: null, name: "animation", decoded: null, urls: [] };

// ---------- helpers ----------

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(2) + " MB";
}

function deltaText(size, original) {
  const pct = Math.abs((1 - size / original) * 100).toFixed(1);
  if (size < original) return pct + "% smaller than the original";
  if (size > original) return pct + "% larger than the original";
  return "Same size as the original";
}

function makeUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.urls.push(url);
  return url;
}

function download(blob, filename) {
  const a = document.createElement("a");
  a.href = makeUrl(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function showError(message) {
  $("error").textContent = message;
  $("error").hidden = !message;
}

// ---------- Gifsicle ----------

function flagsFor(s) {
  const flags = [s.level];
  if (s.lossy > 0) flags.push("--lossy=" + s.lossy);
  if (s.colors > 0) {
    flags.push("--colors " + Math.max(2, s.colors));
    if (s.method) flags.push("--color-method=" + s.method);
    if (s.dither === "none") flags.push("--no-dither");
    else if (s.dither) flags.push("--dither=" + s.dither);
  }
  if (s.scale < 100) flags.push("--scale " + (s.scale / 100));
  return flags.join(" ");
}

async function runGifsicle(settings) {
  const out = await gifsicle.run({
    input: [{ file: state.bytes.slice(0), name: "in.gif" }],
    command: [flagsFor(settings) + " in.gif -o /out/out.gif"]
  });
  if (!out || !out.length) throw new Error("Gifsicle did not produce a file.");
  return new Blob([await out[0].arrayBuffer()], { type: "image/gif" });
}

// ---------- GIF decoding ----------

function decodeGif(buffer) {
  const gif = parseGIF(buffer);
  const frames = decompressFrames(gif, true);
  if (!frames.length) throw new Error("This GIF has no frames.");
  // Browsers play frames marked faster than 20 ms at 100 ms, so do the same.
  const delays = frames.map((f) => (f.delay < 20 ? 100 : f.delay));
  return {
    width: gif.lsd.width,
    height: gif.lsd.height,
    frames,
    delays,
    duration: delays.reduce((a, b) => a + b, 0)
  };
}

// Calls onFrame(canvas, index) with the fully drawn picture for each frame in order.
async function eachComposedFrame(decoded, onFrame) {
  const full = document.createElement("canvas");
  full.width = decoded.width;
  full.height = decoded.height;
  const ctx = full.getContext("2d", { willReadFrequently: true });
  const patch = document.createElement("canvas");
  const pctx = patch.getContext("2d");
  let previous = null;
  let saved = null;

  for (let i = 0; i < decoded.frames.length; i++) {
    const f = decoded.frames[i];
    // Apply how the previous frame asked to be cleaned up.
    if (previous) {
      if (previous.disposalType === 2) {
        ctx.clearRect(previous.dims.left, previous.dims.top, previous.dims.width, previous.dims.height);
      } else if (previous.disposalType === 3 && saved) {
        ctx.putImageData(saved, 0, 0);
      }
    }
    saved = f.disposalType === 3 ? ctx.getImageData(0, 0, full.width, full.height) : null;

    patch.width = f.dims.width;
    patch.height = f.dims.height;
    pctx.putImageData(new ImageData(f.patch, f.dims.width, f.dims.height), 0, 0);
    ctx.drawImage(patch, f.dims.left, f.dims.top);
    previous = f;
    await onFrame(full, i);
  }
}

// ---------- WebM ----------

function webmSupported() {
  return typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
}

async function pickEncoderConfig(width, height, fps, quality) {
  const q = WEBM_QUALITY[quality];
  const bitrate = Math.max(100000, Math.round(width * height * fps * q.bpp));
  const base = { width, height, framerate: fps, latencyMode: "quality" };
  // The "text" content hint turns on screen content coding, which suits screen recordings
  // and made files about 30% smaller in testing. Browsers that do not know it are tried without it.
  const candidates = [
    { muxCodec: "V_VP9", useQuantizer: true, config: { ...base, codec: "vp09.00.10.08", bitrateMode: "quantizer", contentHint: "text" } },
    { muxCodec: "V_VP9", useQuantizer: true, config: { ...base, codec: "vp09.00.10.08", bitrateMode: "quantizer" } },
    { muxCodec: "V_VP9", useQuantizer: false, config: { ...base, codec: "vp09.00.10.08", bitrate, bitrateMode: "variable" } },
    { muxCodec: "V_VP8", useQuantizer: false, config: { ...base, codec: "vp8", bitrate, bitrateMode: "variable" } }
  ];
  for (const c of candidates) {
    try {
      const r = await VideoEncoder.isConfigSupported(c.config);
      if (r && r.supported) return { ...c, quantizer: q.quantizer };
    } catch (e) { /* try the next one */ }
  }
  throw new Error("This browser cannot encode VP9 or VP8 video.");
}

async function makeWebm(decoded, options) {
  if (!webmSupported()) throw new Error("This browser cannot encode video. Try a current version of Chrome, Edge, or Firefox.");
  // Video encoders want even pixel dimensions.
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const width = even(decoded.width * options.scale / 100);
  const height = even(decoded.height * options.scale / 100);
  const fps = Math.min(60, Math.max(1, Math.round(decoded.frames.length / (decoded.duration / 1000))));
  const pick = await pickEncoderConfig(width, height, fps, options.quality);

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({ target, video: { codec: pick.muxCodec, width, height, frameRate: fps } });
  let failure = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { failure = e; }
  });
  encoder.configure(pick.config);

  const out = document.createElement("canvas");
  out.width = width;
  out.height = height;
  const octx = out.getContext("2d");
  octx.imageSmoothingQuality = "high";

  let timeUs = 0;
  await eachComposedFrame(decoded, async (canvas, i) => {
    if (failure) throw failure;
    octx.fillStyle = options.background;
    octx.fillRect(0, 0, width, height);
    octx.drawImage(canvas, 0, 0, width, height);
    const durationUs = decoded.delays[i] * 1000;
    const frame = new VideoFrame(out, { timestamp: timeUs, duration: durationUs });
    const encodeOptions = { keyFrame: i % 120 === 0 };
    if (pick.useQuantizer) encodeOptions.vp9 = { quantizer: pick.quantizer };
    encoder.encode(frame, encodeOptions);
    frame.close();
    timeUs += durationUs;
    // Do not let frames pile up in the encoder on long GIFs.
    while (encoder.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 5));
  });
  // A WebM file ends at the start time of its last frame, which would cut off the time the GIF
  // holds its final frame. Repeating the final picture at the end time keeps the full length.
  if (!failure) {
    const last = new VideoFrame(out, { timestamp: timeUs, duration: 1000 });
    const lastOptions = { keyFrame: false };
    if (pick.useQuantizer) lastOptions.vp9 = { quantizer: pick.quantizer };
    encoder.encode(last, lastOptions);
    last.close();
  }
  await encoder.flush();
  if (failure) throw failure;
  encoder.close();
  muxer.finalize();
  return { blob: new Blob([target.buffer], { type: "video/webm" }), width, height, codec: pick.muxCodec === "V_VP9" ? "VP9" : "VP8" };
}

// ---------- cards ----------

function makeCard({ title, flags, blob, kind, filename, onTweak, tweakLabel }) {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset.kind = kind;
  card.dataset.size = blob.size;

  const preview = document.createElement("div");
  preview.className = "preview";
  if (kind === "webm") {
    const v = document.createElement("video");
    v.src = makeUrl(blob);
    v.autoplay = true; v.loop = true; v.muted = true; v.playsInline = true;
    preview.appendChild(v);
  } else {
    const img = document.createElement("img");
    img.src = makeUrl(blob);
    img.alt = title + " preview";
    preview.appendChild(img);
  }

  const body = document.createElement("div");
  body.className = "body";
  const h3 = document.createElement("h3");
  h3.textContent = title;
  const fl = document.createElement("p");
  fl.className = "flags";
  fl.textContent = flags;
  const size = document.createElement("p");
  size.className = "size";
  size.textContent = formatBytes(blob.size);
  const delta = document.createElement("p");
  delta.className = "delta";
  delta.textContent = deltaText(blob.size, state.bytes.byteLength);

  const actions = document.createElement("div");
  actions.className = "actions";
  const dl = document.createElement("button");
  dl.type = "button";
  dl.className = "secondary";
  dl.textContent = kind === "webm" ? "Download WebM" : "Download GIF";
  dl.addEventListener("click", () => download(blob, filename));
  actions.appendChild(dl);
  if (onTweak) {
    const tw = document.createElement("button");
    tw.type = "button";
    tw.className = "plain";
    tw.textContent = tweakLabel || "Tweak These Settings";
    tw.addEventListener("click", onTweak);
    actions.appendChild(tw);
  }

  body.append(h3, fl, size, delta, actions);
  card.append(preview, body);
  return card;
}

// Outline the smallest GIF result, so the best size is easy to find.
function markBest() {
  const cards = [...$("results").querySelectorAll('.card[data-kind="gif"]')];
  let best = null;
  cards.forEach((c) => {
    c.classList.remove("best");
    if (!best || Number(c.dataset.size) < Number(best.dataset.size)) best = c;
  });
  if (best && Number(best.dataset.size) < state.bytes.byteLength) best.classList.add("best");
}

// ---------- settings panels ----------

function readGifSettings() {
  return {
    level: $("optLevel").value,
    lossy: Number($("lossy").value),
    colors: Number($("colors").value),
    method: $("colorMethod").value,
    dither: $("dither").value,
    scale: Number($("scale").value)
  };
}

function loadGifSettings(s) {
  $("optLevel").value = s.level;
  $("lossy").value = s.lossy;
  $("colors").value = s.colors;
  $("colorMethod").value = s.method;
  $("dither").value = s.dither;
  $("scale").value = s.scale;
  refreshOutputs();
  $("gifSettings").scrollIntoView({ behavior: "smooth", block: "start" });
}

function refreshOutputs() {
  $("lossyOut").textContent = $("lossy").value === "0" ? "Off" : $("lossy").value;
  const colors = Number($("colors").value);
  $("colorsOut").textContent = colors === 0 ? "Unchanged" : String(Math.max(2, colors));
  $("scaleOut").textContent = $("scale").value + "%";
  $("webmScaleOut").textContent = $("webmScale").value + "%";
}

async function runCustomGif() {
  const run = state.run;
  const settings = readGifSettings();
  const button = $("runCustom");
  button.disabled = true;
  button.textContent = "Optimizing";
  try {
    const blob = await runGifsicle(settings);
    if (run !== state.run) return;
    $("customSlot").textContent = "";
    $("customSlot").appendChild(makeCard({
      title: "Custom GIF", flags: flagsFor(settings), blob, kind: "gif",
      filename: state.name + "-optimized.gif"
    }));
  } catch (e) {
    if (run === state.run) showError("Gifsicle could not process this file with these settings. " + (e && e.message ? e.message : ""));
  } finally {
    button.disabled = false;
    button.textContent = "Optimize GIF";
  }
}

function readWebmSettings() {
  return { quality: $("webmQuality").value, scale: Number($("webmScale").value), background: $("webmBg").value };
}

function webmFlags(options, result) {
  const q = options.quality.charAt(0).toUpperCase() + options.quality.slice(1);
  return result.codec + ", " + q + " quality, " + result.width + " x " + result.height;
}

async function runCustomWebm() {
  const run = state.run;
  const options = readWebmSettings();
  const button = $("runWebm");
  button.disabled = true;
  button.textContent = "Converting";
  try {
    const result = await makeWebm(state.decoded, options);
    if (run !== state.run) return;
    $("webmSlot").textContent = "";
    $("webmSlot").appendChild(makeCard({
      title: "Custom WebM", flags: webmFlags(options, result), blob: result.blob, kind: "webm",
      filename: state.name + ".webm"
    }));
  } catch (e) {
    if (run === state.run) showError("The WebM could not be made. " + (e && e.message ? e.message : ""));
  } finally {
    button.disabled = false;
    button.textContent = "Convert to WebM";
  }
}

// ---------- loading a file ----------

async function loadFile(file) {
  showError("");
  const buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer.slice(0, 6));
  const signature = String.fromCharCode(...head);
  if (signature !== "GIF89a" && signature !== "GIF87a") {
    showError("That file is not a GIF. Choose a file that ends in .gif.");
    return;
  }

  let decoded;
  try {
    decoded = decodeGif(buffer);
  } catch (e) {
    showError("This GIF could not be read. " + (e && e.message ? e.message : ""));
    return;
  }

  // Start a new run. Anything still working on the previous file is ignored when it finishes.
  const run = ++state.run;
  state.urls.forEach((u) => URL.revokeObjectURL(u));
  state.urls = [];
  state.file = file;
  state.bytes = buffer;
  state.decoded = decoded;
  state.name = (file.name || "animation").replace(/\.gif$/i, "") || "animation";

  const facts = [
    [formatBytes(buffer.byteLength), "File size"],
    [decoded.width + " x " + decoded.height, "Pixels"],
    [String(decoded.frames.length), decoded.frames.length === 1 ? "Frame" : "Frames"],
    [(decoded.duration / 1000).toFixed(1) + " s", "Duration"]
  ];
  $("facts").textContent = "";
  facts.forEach(([value, label]) => {
    const li = document.createElement("li");
    const b = document.createElement("b");
    b.textContent = value;
    const span = document.createElement("span");
    span.textContent = label;
    li.append(b, span);
    $("facts").appendChild(li);
  });

  $("results").textContent = "";
  $("customSlot").textContent = "";
  $("webmSlot").textContent = "";
  $("originalSection").hidden = false;
  $("resultsSection").hidden = false;
  $("settingsSection").hidden = false;
  $("runWebm").disabled = !webmSupported();

  const original = makeCard({
    title: "Original", flags: file.name || "Unnamed file",
    blob: new Blob([buffer], { type: "image/gif" }), kind: "original", filename: file.name || "original.gif"
  });
  original.querySelector(".delta").textContent = "The file you dropped";
  original.querySelector(".actions").remove();
  $("results").appendChild(original);

  const total = PRESETS.length + 1;
  let done = 0;
  const step = () => {
    done += 1;
    $("progress").textContent = done < total ? "Working on " + (done + 1) + " of " + total + "." : "";
  };
  $("progress").textContent = "Working on 1 of " + total + ".";

  // WebM first, because it is usually the smallest result.
  try {
    const options = { quality: "medium", scale: 100, background: "#ffffff" };
    const result = await makeWebm(decoded, options);
    if (run !== state.run) return;
    $("results").appendChild(makeCard({
      title: "WebM", flags: webmFlags(options, result), blob: result.blob, kind: "webm",
      filename: state.name + ".webm", tweakLabel: "Tweak WebM Settings",
      onTweak: () => {
        $("webmQuality").value = options.quality;
        $("webmScale").value = options.scale;
        $("webmBg").value = options.background;
        refreshOutputs();
        $("webmSettings").scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }));
  } catch (e) {
    if (run !== state.run) return;
    const note = document.createElement("div");
    note.className = "card";
    note.dataset.kind = "note";
    const body = document.createElement("div");
    body.className = "body";
    const h3 = document.createElement("h3");
    h3.textContent = "WebM";
    const p = document.createElement("p");
    p.className = "flags";
    p.textContent = "No WebM was made. " + (e && e.message ? e.message : "");
    body.append(h3, p);
    note.appendChild(body);
    $("results").appendChild(note);
  }
  step();

  for (const preset of PRESETS) {
    try {
      const blob = await runGifsicle(preset.settings);
      if (run !== state.run) return;
      $("results").appendChild(makeCard({
        title: preset.title, flags: flagsFor(preset.settings), blob, kind: "gif",
        filename: state.name + "-" + preset.title.toLowerCase().replace(/\s+/g, "-") + ".gif",
        onTweak: () => loadGifSettings(preset.settings)
      }));
      markBest();
    } catch (e) {
      if (run !== state.run) return;
      showError("Gifsicle failed on the " + preset.title + " preview. " + (e && e.message ? e.message : ""));
    }
    step();
  }
}

// ---------- wiring ----------

const drop = $("drop");
$("file").addEventListener("change", (e) => {
  if (e.target.files[0]) loadFile(e.target.files[0]);
  e.target.value = "";
});
drop.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("file").click(); }
});
["dragenter", "dragover"].forEach((type) => drop.addEventListener(type, (e) => {
  e.preventDefault();
  drop.classList.add("over");
}));
["dragleave", "drop"].forEach((type) => drop.addEventListener(type, (e) => {
  e.preventDefault();
  drop.classList.remove("over");
}));
drop.addEventListener("drop", (e) => {
  const file = e.dataTransfer && e.dataTransfer.files[0];
  if (file) loadFile(file);
});
// Dropping a file outside the box should not make the browser open it.
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

["lossy", "colors", "scale", "webmScale"].forEach((id) => $(id).addEventListener("input", refreshOutputs));
$("runCustom").addEventListener("click", runCustomGif);
$("runWebm").addEventListener("click", runCustomWebm);
refreshOutputs();
