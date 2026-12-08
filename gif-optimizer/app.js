// GIF Optimizer.
//   Input: an animated GIF, or a video the browser can play (MP4, MOV).
//   Output: smaller GIFs made by Gifsicle (WebAssembly), and a WebM video.
//   gifuct-js reads GIF frames, gifenc writes a GIF from video frames,
//   WebCodecs encodes video, and webm-muxer writes the WebM file.
import gifsicle from "./vendor/gifsicle.min.js";
import { parseGIF, decompressFrames } from "./vendor/gifuct.mjs";
import { GIFEncoder, quantize, applyPalette } from "./vendor/gifenc.mjs";
import { Muxer, ArrayBufferTarget } from "./vendor/webm-muxer.mjs";

// The GIF versions made automatically on every conversion.
const PRESETS = [
  { title: "Lossless", settings: { level: "-O3", lossy: 0, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "Light Lossy", settings: { level: "-O3", lossy: 30, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "Medium Lossy", settings: { level: "-O3", lossy: 80, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "Heavy Lossy", settings: { level: "-O3", lossy: 200, colors: 0, method: "", dither: "", scale: 100 } },
  { title: "64 Colors", settings: { level: "-O3", lossy: 80, colors: 64, method: "", dither: "", scale: 100 } },
  { title: "Half Size", settings: { level: "-O3", lossy: 80, colors: 0, method: "", dither: "", scale: 50 } }
];

// Bits per pixel per frame for each quality name. The encoder treats the resulting bitrate as a
// ceiling: a still screen uses far less, and fast motion cannot make the file balloon.
const WEBM_QUALITY = {
  high: { bpp: 0.14 },
  medium: { bpp: 0.07 },
  low: { bpp: 0.035 }
};

const WIDTHS = [1920, 1280, 960, 800, 640, 480, 320];
const MAX_FRAMES = 1200;

const $ = (id) => document.getElementById(id);

// state.source describes the dropped file. state.run goes up by one on every new file and every
// conversion, so work that belongs to an older run can tell it is stale and stop.
const state = { run: 0, source: null, baseGif: null, frames: null, urls: [], sourceUrls: [], busy: false };

// ---------- helpers ----------

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(2) + " MB";
}

function formatSeconds(ms) {
  return (ms / 1000).toFixed(2) + " s";
}

function deltaText(size, original) {
  const pct = Math.abs((1 - size / original) * 100).toFixed(1);
  if (size < original) return pct + "% smaller";
  if (size > original) return pct + "% larger";
  return "Same size";
}

function makeUrl(blob, list) {
  const url = URL.createObjectURL(blob);
  (list || state.urls).push(url);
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

function message(e) {
  return e && e.message ? e.message : "";
}

const pause = () => new Promise((r) => setTimeout(r, 0));

class StaleRun extends Error {}
function checkRun(run) {
  if (run !== state.run) throw new StaleRun();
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

async function gifsicleRun(buffer, command) {
  const out = await gifsicle.run({
    input: [{ file: buffer.slice(0), name: "in.gif" }],
    command: [command]
  });
  if (!out || !out.length) throw new Error("Gifsicle did not produce a file.");
  return out[0].arrayBuffer();
}

async function optimizeGif(settings) {
  const buffer = await gifsicleRun(state.baseGif, flagsFor(settings) + " in.gif -o /out/out.gif");
  return new Blob([buffer], { type: "image/gif" });
}

// ---------- GIF reading ----------

function decodeGif(buffer) {
  const gif = parseGIF(buffer);
  const frames = decompressFrames(gif, true);
  if (!frames.length) throw new Error("This GIF has no frames.");
  // Browsers play frames marked faster than 20 ms at 100 ms, so do the same.
  const delays = frames.map((f) => (f.delay < 20 ? 100 : f.delay));
  const starts = [];
  let t = 0;
  delays.forEach((d) => { starts.push(t); t += d; });
  return { width: gif.lsd.width, height: gif.lsd.height, frames, delays, starts, duration: t };
}

// Draws GIF frames one after another onto one canvas, following each frame's clean up rule.
class GifComposer {
  constructor(decoded) {
    this.decoded = decoded;
    this.canvas = document.createElement("canvas");
    this.canvas.width = decoded.width;
    this.canvas.height = decoded.height;
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    this.patch = document.createElement("canvas");
    this.pctx = this.patch.getContext("2d");
    this.reset();
  }
  reset() {
    this.index = -1;
    this.previous = null;
    this.saved = null;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
  // Draws the next frame and returns its index.
  next() {
    const f = this.decoded.frames[this.index + 1];
    const p = this.previous;
    if (p) {
      if (p.disposalType === 2) this.ctx.clearRect(p.dims.left, p.dims.top, p.dims.width, p.dims.height);
      else if (p.disposalType === 3 && this.saved) this.ctx.putImageData(this.saved, 0, 0);
    }
    this.saved = f.disposalType === 3 ? this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height) : null;
    this.patch.width = f.dims.width;
    this.patch.height = f.dims.height;
    this.pctx.putImageData(new ImageData(f.patch, f.dims.width, f.dims.height), 0, 0);
    this.ctx.drawImage(this.patch, f.dims.left, f.dims.top);
    this.previous = f;
    this.index += 1;
    return this.index;
  }
  // Draws forward (or starts over) until the given frame is on the canvas.
  goTo(index) {
    if (index < this.index) this.reset();
    while (this.index < index) this.next();
  }
}

// The first and last GIF frame inside the trim range.
function gifFrameRange(decoded, startMs, endMs) {
  let first = 0;
  while (first < decoded.frames.length - 1 && decoded.starts[first] < startMs - 0.5) first += 1;
  let last = decoded.frames.length - 1;
  while (last > first && decoded.starts[last] >= endMs - 0.5) last -= 1;
  return { first, last };
}

// ---------- video reading ----------

function loadVideo(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadeddata = () => resolve(v);
    v.onerror = () => reject(new Error("The browser could not open this file as a video. It may use a codec this browser does not support."));
    v.src = url;
  });
}

function seekVideo(v, seconds) {
  return new Promise((resolve, reject) => {
    if (Math.abs(v.currentTime - seconds) < 0.0005 && !v.seeking && v.readyState >= 2) { resolve(); return; }
    const timer = setTimeout(() => { cleanup(); reject(new Error("The video stopped responding while reading frames.")); }, 15000);
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error("The video could not be read at " + seconds.toFixed(2) + " s.")); };
    function cleanup() {
      clearTimeout(timer);
      v.removeEventListener("seeked", done);
      v.removeEventListener("error", fail);
    }
    v.addEventListener("seeked", done);
    v.addEventListener("error", fail);
    v.currentTime = seconds;
  });
}

// ---------- frame sources ----------
// A frame source is { width, height, count, durationMs, each(callback) }.
// each() calls callback(canvas, index, delayMs) for every frame in the trim range, in order.

function gifFrameSource(decoded, startMs, endMs) {
  const { first, last } = gifFrameRange(decoded, startMs, endMs);
  const delays = decoded.delays.slice(first, last + 1);
  return {
    width: decoded.width,
    height: decoded.height,
    count: last - first + 1,
    durationMs: delays.reduce((a, b) => a + b, 0),
    first, last,
    async each(callback) {
      const composer = new GifComposer(decoded);
      for (let i = 0; i <= last; i++) {
        composer.next();
        if (i >= first) await callback(composer.canvas, i - first, decoded.delays[i]);
      }
    }
  };
}

function videoFrameSource(source, startMs, endMs, fps, maxWidth) {
  const scale = Math.min(1, maxWidth / source.width);
  const width = Math.max(2, Math.round(source.width * scale));
  const height = Math.max(2, Math.round(source.height * scale));
  const count = Math.max(1, Math.round((endMs - startMs) / 1000 * fps));
  const delayMs = 1000 / fps;
  return {
    width, height, count,
    durationMs: count * delayMs,
    async each(callback) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.imageSmoothingQuality = "high";
      const lastTime = Math.max(0, source.durationMs / 1000 - 0.001);
      for (let i = 0; i < count; i++) {
        await seekVideo(source.sampler, Math.min(lastTime, startMs / 1000 + i / fps));
        ctx.drawImage(source.sampler, 0, 0, width, height);
        await callback(canvas, i, delayMs);
      }
    },
    // A few evenly spaced small frames, used to choose one color palette for the whole GIF.
    async samplePixels(samples) {
      const w = Math.min(width, 320);
      const h = Math.max(1, Math.round(height * w / width));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const n = Math.min(samples, count);
      const all = new Uint8ClampedArray(n * w * h * 4);
      const lastTime = Math.max(0, source.durationMs / 1000 - 0.001);
      for (let k = 0; k < n; k++) {
        const i = n === 1 ? 0 : Math.round(k * (count - 1) / (n - 1));
        await seekVideo(source.sampler, Math.min(lastTime, startMs / 1000 + i / fps));
        ctx.drawImage(source.sampler, 0, 0, w, h);
        all.set(ctx.getImageData(0, 0, w, h).data, k * w * h * 4);
      }
      return all;
    }
  };
}

// ---------- WebM writing ----------

function webmSupported() {
  return typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
}

async function pickEncoderConfig(width, height, fps, quality) {
  const q = WEBM_QUALITY[quality];
  const bitrate = Math.max(100000, Math.round(width * height * fps * q.bpp));
  const base = { width, height, framerate: fps, latencyMode: "quality" };
  // The "text" content hint turns on screen content coding, which suits screen recordings.
  // Browsers that do not know it are tried without it.
  const candidates = [
    { muxCodec: "V_VP9", config: { ...base, codec: "vp09.00.10.08", bitrate, bitrateMode: "variable", contentHint: "text" } },
    { muxCodec: "V_VP9", config: { ...base, codec: "vp09.00.10.08", bitrate, bitrateMode: "variable" } },
    { muxCodec: "V_VP8", config: { ...base, codec: "vp8", bitrate, bitrateMode: "variable" } }
  ];
  for (const c of candidates) {
    try {
      const r = await VideoEncoder.isConfigSupported(c.config);
      if (r && r.supported) return c;
    } catch (e) { /* try the next one */ }
  }
  throw new Error("This browser cannot encode VP9 or VP8 video.");
}

// Returns { add(canvas, delayMs), finish() } for writing one WebM file frame by frame.
async function createWebmWriter(frames, options) {
  if (!webmSupported()) throw new Error("This browser cannot encode video. Try a current version of Chrome or Edge.");
  // Video encoders want even pixel dimensions.
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const width = even(frames.width * options.scale / 100);
  const height = even(frames.height * options.scale / 100);
  const fps = Math.min(60, Math.max(1, Math.round(frames.count / (frames.durationMs / 1000))));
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
  let index = 0;

  function encode(durationUs, keyFrame) {
    const frame = new VideoFrame(out, { timestamp: Math.round(timeUs), duration: Math.round(durationUs) });
    encoder.encode(frame, { keyFrame });
    frame.close();
  }

  return {
    async add(canvas, delayMs) {
      if (failure) throw failure;
      octx.fillStyle = options.background;
      octx.fillRect(0, 0, width, height);
      octx.drawImage(canvas, 0, 0, width, height);
      encode(delayMs * 1000, index % 120 === 0);
      timeUs += delayMs * 1000;
      index += 1;
      // Do not let frames pile up in the encoder on long clips.
      while (encoder.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 5));
    },
    async finish() {
      // A WebM file ends at the start time of its last frame, which would cut off the time the
      // final frame is held. Repeating the final picture at the end time keeps the full length.
      if (!failure && index > 0) encode(1000, false);
      await encoder.flush();
      if (failure) throw failure;
      encoder.close();
      muxer.finalize();
      return {
        blob: new Blob([target.buffer], { type: "video/webm" }),
        width, height,
        codec: pick.muxCodec === "V_VP9" ? "VP9" : "VP8"
      };
    }
  };
}

function webmFlags(options, result) {
  const q = options.quality.charAt(0).toUpperCase() + options.quality.slice(1);
  return result.codec + ", " + q + " quality, " + result.width + " x " + result.height;
}

// ---------- GIF writing (from video frames) ----------

// Picks 256 colors for a whole video from sample pixels. The quantizer blends similar colors,
// which can turn a white background slightly gray, so the most common exact colors (the
// background and other large flat areas) are written back into the palette unchanged.
function buildPalette(pixels) {
  const palette = quantize(pixels, 256, { format: "rgb565" });
  const counts = new Map();
  const n = pixels.length / 4;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const key = (pixels[o] << 16) | (pixels[o + 1] << 8) | pixels[o + 2];
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const common = [...counts.entries()]
    .filter(([, count]) => count >= n * 0.005)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16);
  const taken = new Set();
  const exact = [];
  common.forEach(([key]) => {
    const r = key >> 16, g = (key >> 8) & 255, b = key & 255;
    let best = -1;
    let bestDistance = Infinity;
    palette.forEach((c, index) => {
      if (taken.has(index)) return;
      const d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2;
      if (d < bestDistance) { bestDistance = d; best = index; }
    });
    if (best >= 0) { palette[best] = [r, g, b]; taken.add(best); exact.push(best); }
  });
  // exact lists the palette entries that hold those common colors, most common first.
  return { palette, exact };
}

// Returns { add(canvas, delayMs), finish() }. Every frame uses the same palette, so areas that do
// not change stay pixel for pixel identical, which is what lets Gifsicle shrink the file.
function createGifWriter(width, height, { palette, exact }) {
  const gif = GIFEncoder();
  let first = true;
  let timeMs = 0;
  // Colors are grouped into small bins (5 bits red, 6 green, 5 blue) before matching. Video
  // compression leaves faint noise, for example a white area that flickers between 254 and 255,
  // and matching by bin makes that noise land on one palette entry so Gifsicle can remove it.
  // A bin that holds one of the common exact colors always maps to that color.
  const binOf = (r, g, b) => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
  const bins = new Map();
  exact.forEach((index) => {
    const c = palette[index];
    const key = binOf(c[0], c[1], c[2]);
    if (!bins.has(key)) bins.set(key, index);
  });
  function lookup(r, g, b) {
    const key = binOf(r, g, b);
    let at = bins.get(key);
    if (at === undefined) {
      // Match from the middle of the bin, so the answer does not depend on which pixel came first.
      const cr = (r & 0xf8) | 4, cg = (g & 0xfc) | 2, cb = (b & 0xf8) | 4;
      let bestDistance = Infinity;
      at = 0;
      for (let p = 0; p < palette.length; p++) {
        const c = palette[p];
        const d = (c[0] - cr) * (c[0] - cr) + (c[1] - cg) * (c[1] - cg) + (c[2] - cb) * (c[2] - cb);
        if (d < bestDistance) { bestDistance = d; at = p; }
      }
      bins.set(key, at);
    }
    return at;
  }
  return {
    add(canvas, delayMs) {
      const data = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, width, height).data;
      const indexed = new Uint8Array(width * height);
      for (let i = 0, o = 0; i < indexed.length; i++, o += 4) indexed[i] = lookup(data[o], data[o + 1], data[o + 2]);
      // GIF delays are whole hundredths of a second. Rounding the running time, not each delay,
      // keeps the total length right at frame rates like 15 per second.
      const start = Math.round(timeMs / 10) * 10;
      timeMs += delayMs;
      const end = Math.round(timeMs / 10) * 10;
      gif.writeFrame(indexed, width, height, { palette: first ? palette : undefined, delay: Math.max(20, end - start), first });
      first = false;
    },
    finish() {
      gif.finish();
      const bytes = gif.bytes();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
  };
}

// Writes a GIF from fully drawn GIF frames, used when a GIF is trimmed. Each frame keeps its exact
// colors when it has 256 or fewer, which covers almost every GIF. Every frame is a complete
// picture that replaces the one before it, and Gifsicle then removes the repeated pixels.
function createExactGifWriter(width, height) {
  const gif = GIFEncoder();
  return {
    add(canvas, delayMs) {
      const data = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, width, height).data;
      const n = width * height;
      let indexed = new Uint8Array(n);
      let palette = [];
      const seen = new Map();
      let clear = false;
      let tooMany = false;
      for (let i = 0; i < n && !tooMany; i++) {
        const o = i * 4;
        if (data[o + 3] < 128) { clear = true; continue; }
        const key = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
        let at = seen.get(key);
        if (at === undefined) {
          at = palette.length;
          if (at >= 256) { tooMany = true; break; }
          seen.set(key, at);
          palette.push([data[o], data[o + 1], data[o + 2]]);
        }
        indexed[i] = at;
      }
      if (!tooMany) {
        for (let i = 0; i < n && !clear; i++) if (data[i * 4 + 3] < 128) clear = true;
      }
      if (tooMany || (clear && palette.length > 255)) {
        // More colors than one GIF frame can hold, so pick the closest 256 (or 255 plus clear).
        clear = false;
        for (let i = 0; i < n && !clear; i++) if (data[i * 4 + 3] < 128) clear = true;
        palette = quantize(data, clear ? 255 : 256, { format: "rgb565" });
        indexed = applyPalette(data, palette, "rgb565");
      }
      let clearIndex = 0;
      if (clear) {
        clearIndex = palette.length;
        palette.push([0, 0, 0]);
        for (let i = 0; i < n; i++) if (data[i * 4 + 3] < 128) indexed[i] = clearIndex;
      }
      gif.writeFrame(indexed, width, height, {
        palette, delay: Math.max(20, Math.round(delayMs / 10) * 10),
        transparent: clear, transparentIndex: clearIndex, dispose: 2
      });
    },
    finish() {
      gif.finish();
      const bytes = gif.bytes();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
  };
}

// ---------- results list ----------

function showInStage(row) {
  [...$("results").children].forEach((r) => r.classList.toggle("selected", r === row));
  const stage = $("resultStage");
  stage.textContent = "";
  let node;
  if (row.dataset.media === "video") {
    node = document.createElement("video");
    node.src = row.dataset.url;
    node.autoplay = true; node.loop = true; node.muted = true; node.playsInline = true; node.controls = true;
  } else {
    node = document.createElement("img");
    node.src = row.dataset.url;
    node.alt = row.dataset.title;
  }
  stage.appendChild(node);
  $("resultName").textContent = row.dataset.title + ", " + row.dataset.sizeText;
}

function makeRow({ id, title, flags, blob, media, filename, onTweak, tweakLabel, isOriginal }) {
  const row = document.createElement("div");
  row.className = "row";
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  if (id) row.dataset.id = id;
  row.dataset.title = title;
  row.dataset.media = media;
  row.dataset.url = makeUrl(blob);
  row.dataset.sizeText = formatBytes(blob.size);

  const h3 = document.createElement("h3");
  h3.textContent = title;
  const size = document.createElement("p");
  size.className = "size";
  size.textContent = formatBytes(blob.size);
  const fl = document.createElement("p");
  fl.className = "flags";
  fl.textContent = flags;
  const delta = document.createElement("p");
  delta.className = "delta";
  delta.textContent = isOriginal ? "" : deltaText(blob.size, state.source.size);

  const actions = document.createElement("div");
  actions.className = "actions";
  if (!isOriginal) {
    const dl = document.createElement("button");
    dl.type = "button";
    dl.className = "secondary";
    dl.textContent = media === "video" ? "Download WebM" : "Download GIF";
    dl.addEventListener("click", (e) => { e.stopPropagation(); download(blob, filename); });
    actions.appendChild(dl);
  }
  if (onTweak) {
    const tw = document.createElement("button");
    tw.type = "button";
    tw.className = "plain";
    tw.textContent = tweakLabel || "Tweak These Settings";
    tw.addEventListener("click", (e) => { e.stopPropagation(); onTweak(); });
    actions.appendChild(tw);
  }

  row.append(h3, size, fl, delta, actions);
  row.addEventListener("click", () => showInStage(row));
  row.addEventListener("keydown", (e) => {
    if (e.target === row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showInStage(row); }
  });
  return row;
}

// Adds a row, or replaces the row with the same id (used by the two custom results).
function putRow(row, select) {
  const old = row.dataset.id ? $("results").querySelector('.row[data-id="' + row.dataset.id + '"]') : null;
  if (old) old.replaceWith(row);
  else $("results").appendChild(row);
  if (select) showInStage(row);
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
  $("gifSettings").scrollIntoView({ block: "start" });
}

function readWebmSettings() {
  return { quality: $("webmQuality").value, scale: Number($("webmScale").value), background: $("webmBg").value };
}

function refreshOutputs() {
  $("lossyOut").textContent = $("lossy").value === "0" ? "Off" : $("lossy").value;
  const colors = Number($("colors").value);
  $("colorsOut").textContent = colors === 0 ? "Unchanged" : String(Math.max(2, colors));
  $("scaleOut").textContent = $("scale").value + "%";
  $("webmScaleOut").textContent = $("webmScale").value + "%";
}

function setBusy(busy) {
  state.busy = busy;
  ["convert", "runCustom", "runWebm", "trimStart", "trimEnd", "fps", "maxWidth"].forEach((id) => { $(id).disabled = busy; });
  if (!busy) {
    $("runCustom").disabled = !state.baseGif;
    $("runWebm").disabled = !state.frames || !webmSupported();
  }
}

async function runCustomGif() {
  const run = state.run;
  const settings = readGifSettings();
  setBusy(true);
  $("progress").textContent = "Optimizing the GIF.";
  try {
    const blob = await optimizeGif(settings);
    checkRun(run);
    putRow(makeRow({
      id: "custom-gif", title: "Custom GIF", flags: flagsFor(settings), blob, media: "image",
      filename: state.source.name + "-optimized.gif"
    }), true);
    $("resultsSection").scrollIntoView({ block: "start" });
  } catch (e) {
    if (!(e instanceof StaleRun)) showError("Gifsicle could not process this file with these settings. " + message(e));
  } finally {
    if (run === state.run) { $("progress").textContent = ""; setBusy(false); }
  }
}

async function runCustomWebm() {
  const run = state.run;
  const options = readWebmSettings();
  const frames = state.frames;
  setBusy(true);
  try {
    const writer = await createWebmWriter(frames, options);
    await frames.each(async (canvas, i, delayMs) => {
      checkRun(run);
      $("progress").textContent = "Encoding frame " + (i + 1) + " of " + frames.count + ".";
      await writer.add(canvas, delayMs);
    });
    const result = await writer.finish();
    checkRun(run);
    putRow(makeRow({
      id: "custom-webm", title: "Custom WebM", flags: webmFlags(options, result), blob: result.blob, media: "video",
      filename: state.source.name + ".webm"
    }), true);
    $("resultsSection").scrollIntoView({ block: "start" });
  } catch (e) {
    if (!(e instanceof StaleRun)) showError("The WebM could not be made. " + message(e));
  } finally {
    if (run === state.run) { $("progress").textContent = ""; setBusy(false); }
  }
}

// ---------- trim controls ----------

function trimRange() {
  return { startMs: Number($("trimStart").value), endMs: Number($("trimEnd").value) };
}

function showSourceAt(ms) {
  const s = state.source;
  if (!s) return;
  if (s.kind === "video") {
    s.preview.pause();
    s.preview.currentTime = Math.min(ms / 1000, Math.max(0, s.durationMs / 1000 - 0.001));
  } else {
    let index = 0;
    while (index < s.decoded.frames.length - 1 && s.decoded.starts[index + 1] <= ms + 0.5) index += 1;
    s.composer.goTo(index);
    const c = s.previewCanvas;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(s.composer.canvas, 0, 0);
  }
}

function refreshTrim(moved) {
  const s = state.source;
  const start = $("trimStart");
  const end = $("trimEnd");
  const gap = Math.min(s.durationMs, s.kind === "video" ? 100 : 10);
  // Moving one handle past the other pushes the other one along.
  if (moved === "start" && Number(start.value) > Number(end.value) - gap) end.value = Math.min(s.durationMs, Number(start.value) + gap);
  if (moved === "end" && Number(end.value) < Number(start.value) + gap) start.value = Math.max(0, Number(end.value) - gap);
  if (Number(start.value) > Number(end.value) - gap) start.value = Math.max(0, Number(end.value) - gap);
  const { startMs, endMs } = trimRange();
  $("trimStartOut").textContent = formatSeconds(startMs);
  $("trimEndOut").textContent = formatSeconds(endMs);
  let text = "Length after trim: " + formatSeconds(endMs - startMs);
  if (s.kind === "gif") {
    const r = gifFrameRange(s.decoded, startMs, endMs);
    const n = r.last - r.first + 1;
    text += ", " + n + (n === 1 ? " frame" : " frames");
  }
  $("trimLength").textContent = text;
  if (moved) showSourceAt(moved === "start" ? startMs : Math.max(0, endMs - 1));
}

// ---------- loading a file ----------

function setFacts(facts) {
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
}

async function loadFile(file) {
  showError("");
  const head = new Uint8Array(await file.slice(0, 6).arrayBuffer());
  const signature = String.fromCharCode(...head);
  const isGif = signature === "GIF89a" || signature === "GIF87a";
  const sourceUrls = [];
  let source;

  try {
    if (isGif) {
      const buffer = await file.arrayBuffer();
      const decoded = decodeGif(buffer);
      source = {
        kind: "gif", size: buffer.byteLength, buffer, decoded,
        width: decoded.width, height: decoded.height, durationMs: decoded.duration,
        composer: new GifComposer(decoded), previewCanvas: document.createElement("canvas"),
        blob: new Blob([buffer], { type: "image/gif" })
      };
      source.previewCanvas.width = decoded.width;
      source.previewCanvas.height = decoded.height;
    } else {
      const url = makeUrl(file, sourceUrls);
      const preview = await loadVideo(url);
      const sampler = await loadVideo(url);
      if (!isFinite(preview.duration) || preview.duration <= 0 || !preview.videoWidth) {
        throw new Error("The browser could not read this video's length or size.");
      }
      preview.controls = true;
      source = {
        kind: "video", size: file.size, preview, sampler,
        width: preview.videoWidth, height: preview.videoHeight,
        durationMs: Math.round(preview.duration * 1000), blob: file
      };
    }
  } catch (e) {
    sourceUrls.forEach((u) => URL.revokeObjectURL(u));
    showError(isGif ? "This GIF could not be read. " + message(e)
      : "This file could not be opened. Drop a GIF, MP4, or MOV. " + message(e));
    return;
  }

  // A new file replaces everything from the previous one.
  state.run += 1;
  state.urls.forEach((u) => URL.revokeObjectURL(u));
  state.sourceUrls.forEach((u) => URL.revokeObjectURL(u));
  state.urls = [];
  state.sourceUrls = sourceUrls;
  source.fileName = file.name || (isGif ? "animation.gif" : "video");
  source.name = source.fileName.replace(/\.[a-z0-9]+$/i, "") || "animation";
  state.source = source;
  state.baseGif = null;
  state.frames = null;

  const facts = [
    [formatBytes(source.size), "File size"],
    [source.width + " x " + source.height, "Pixels"]
  ];
  if (isGif) facts.push([String(source.decoded.frames.length), source.decoded.frames.length === 1 ? "Frame" : "Frames"]);
  facts.push([formatSeconds(source.durationMs), "Length"]);
  setFacts(facts);

  $("sourceStage").textContent = "";
  $("sourceStage").appendChild(isGif ? source.previewCanvas : source.preview);
  $("videoFields").hidden = isGif;
  if (!isGif) {
    const select = $("maxWidth");
    select.textContent = "";
    const options = [[source.width, "Original, " + source.width + " pixels"]];
    WIDTHS.filter((w) => w < source.width).forEach((w) => options.push([w, w + " pixels"]));
    options.forEach(([value, label]) => {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = label;
      select.appendChild(o);
    });
    // Start at 960 pixels wide or the original width, whichever is smaller.
    select.value = String(source.width <= 960 ? source.width : 960);
  }

  ["trimStart", "trimEnd"].forEach((id) => {
    $(id).max = source.durationMs;
    $(id).step = source.durationMs < 2000 ? 10 : 20;
  });
  $("trimStart").value = 0;
  $("trimEnd").value = source.durationMs;
  refreshTrim(null);
  showSourceAt(0);

  $("results").textContent = "";
  $("resultStage").textContent = "";
  $("resultName").textContent = "";
  $("progress").textContent = "";
  $("sourceSection").hidden = false;
  $("resultsSection").hidden = true;
  $("settingsSection").hidden = true;
  setBusy(false);

  // A GIF is converted right away, as before. A video waits for trim and size choices.
  if (isGif) convert();
}

// ---------- conversion ----------

async function convert() {
  const source = state.source;
  if (!source || state.busy) return;
  const run = ++state.run;
  showError("");
  state.urls.forEach((u) => URL.revokeObjectURL(u));
  state.urls = [];
  state.baseGif = null;
  state.frames = null;
  $("results").textContent = "";
  $("resultStage").textContent = "";
  $("resultName").textContent = "";
  $("resultsSection").hidden = false;
  $("settingsSection").hidden = false;
  setBusy(true);

  const { startMs, endMs } = trimRange();
  const webmOptions = { quality: "medium", scale: 100, background: "#ffffff" };
  const total = PRESETS.length;

  try {
    putRow(makeRow({
      title: "Original", flags: source.fileName, blob: source.blob,
      media: source.kind === "video" ? "video" : "image", isOriginal: true
    }), true);

    let frames;
    let gifWriter = null;
    if (source.kind === "gif") {
      frames = gifFrameSource(source.decoded, startMs, endMs);
      const whole = frames.first === 0 && frames.last === source.decoded.frames.length - 1;
      // An untrimmed GIF goes to Gifsicle as it is. A trimmed one is written again from its frames.
      if (!whole) gifWriter = createExactGifWriter(frames.width, frames.height);
    } else {
      frames = videoFrameSource(source, startMs, endMs, Number($("fps").value), Number($("maxWidth").value));
      if (frames.count > MAX_FRAMES) {
        throw new Error("That selection is " + frames.count + " frames, and the limit is " + MAX_FRAMES + ". Trim it shorter or lower the frame rate.");
      }
      $("progress").textContent = "Choosing colors.";
      const pixels = await frames.samplePixels(12);
      checkRun(run);
      gifWriter = createGifWriter(frames.width, frames.height, buildPalette(pixels));
    }
    state.frames = frames;

    // One pass over the frames feeds the WebM and, for a video, the first GIF.
    let webmWriter = null;
    let webmError = null;
    try {
      webmWriter = await createWebmWriter(frames, webmOptions);
    } catch (e) {
      webmError = e;
    }
    if (webmWriter || gifWriter) {
      await frames.each(async (canvas, i, delayMs) => {
        checkRun(run);
        $("progress").textContent = "Reading frame " + (i + 1) + " of " + frames.count + ".";
        if (gifWriter) gifWriter.add(canvas, delayMs);
        if (webmWriter) {
          try { await webmWriter.add(canvas, delayMs); } catch (e) { webmError = e; webmWriter = null; }
        }
        if (gifWriter && i % 4 === 0) await pause();
      });
    }
    if (webmWriter) {
      try {
        const result = await webmWriter.finish();
        checkRun(run);
        putRow(makeRow({
          title: "WebM", flags: webmFlags(webmOptions, result), blob: result.blob, media: "video",
          filename: source.name + ".webm", tweakLabel: "Tweak WebM Settings",
          onTweak: () => {
            $("webmQuality").value = webmOptions.quality;
            $("webmScale").value = webmOptions.scale;
            $("webmBg").value = webmOptions.background;
            refreshOutputs();
            $("webmSettings").scrollIntoView({ block: "start" });
          }
        }), false);
      } catch (e) {
        if (e instanceof StaleRun) throw e;
        webmError = e;
      }
    }
    if (webmError) showError("No WebM was made. " + message(webmError));

    // The GIF that Gifsicle starts from.
    state.baseGif = gifWriter ? gifWriter.finish() : source.buffer;

    for (let k = 0; k < PRESETS.length; k++) {
      const preset = PRESETS[k];
      $("progress").textContent = "Making GIF " + (k + 1) + " of " + total + ".";
      try {
        const blob = await optimizeGif(preset.settings);
        checkRun(run);
        putRow(makeRow({
          title: preset.title, flags: flagsFor(preset.settings), blob, media: "image",
          filename: source.name + "-" + preset.title.toLowerCase().replace(/\s+/g, "-") + ".gif",
          onTweak: () => loadGifSettings(preset.settings)
        }), false);
      } catch (e) {
        if (e instanceof StaleRun) throw e;
        showError("Gifsicle failed on the " + preset.title + " version. " + message(e));
      }
    }
  } catch (e) {
    if (!(e instanceof StaleRun)) showError("The conversion stopped. " + message(e));
  } finally {
    if (run === state.run) { $("progress").textContent = ""; setBusy(false); }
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

$("trimStart").addEventListener("input", () => refreshTrim("start"));
$("trimEnd").addEventListener("input", () => refreshTrim("end"));
$("convert").addEventListener("click", convert);
["lossy", "colors", "scale", "webmScale"].forEach((id) => $(id).addEventListener("input", refreshOutputs));
$("runCustom").addEventListener("click", runCustomGif);
$("runWebm").addEventListener("click", runCustomWebm);
refreshOutputs();
