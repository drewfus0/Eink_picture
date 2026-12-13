import { firebaseConfig, DEVICE_ID, ADMIN_EMAIL } from "./firebase-config.js";

// -------------------- State --------------------
const worker = new Worker("./dither-worker.js");
let sourceImage = null; // HTMLImageElement or HTMLCanvasElement
let cleanedSourceCache = { src: null, stripped: null };
let sourceRotationDeg = 0;
let selectedAlgoId = "atkinson";
let latestJobId = 0;
let ditherTimer = null;
let lastRenderedCanvases = new Map(); // algoId -> HTMLCanvasElement
let pendingPackResolve = null;

// Firebase dynamic handles (only initialized when firebaseConfig is filled in)
let fbAuth = null;
let fbDb = null;
let fbModules = null;
let currentUser = null;
let currentUserRole = "none"; // "none" | "unapproved" | "pending" | "guest" | "admin"
let telemetrySubscribed = false;
let gallerySubscribed = false;
let lastKnownPendingCount = 0;

// Gallery state (Recent 10 + Permanent Favorites)
const MAX_RECENT_ITEMS = 10;
let activeViewTab = "workbench"; // "workbench" | "library"
let recentItemsMap = {};
let favoriteItemsMap = {};
let activeFrameBaseId = "";
const unpackedCanvasCache = new Map(); // `${imageId}:${previewMode}` -> HTMLCanvasElement
const blobMemCache = new Map();        // imageId -> { zlibB64, mount, algo }

// -------------------- DOM Elements --------------------
const el = {
  dropzone: document.getElementById("dropzone"),
  fileInput: document.getElementById("fileInput"),
  btnSampleScene: document.getElementById("btnSampleScene"),
  selAspect: document.getElementById("selAspect"),
  selFit: document.getElementById("selFit"),
  selBgColor: document.getElementById("selBgColor"),
  chkStripChecker: document.getElementById("chkStripChecker"),
  rngZoom: document.getElementById("rngZoom"),
  valZoom: document.getElementById("valZoom"),
  btnRotateSrc: document.getElementById("btnRotateSrc"),
  rngPanX: document.getElementById("rngPanX"),
  valPanX: document.getElementById("valPanX"),
  rngPanY: document.getElementById("rngPanY"),
  valPanY: document.getElementById("valPanY"),

  selPaletteMode: document.getElementById("selPaletteMode"),
  selDistanceMode: document.getElementById("selDistanceMode"),
  selPreviewMode: document.getElementById("selPreviewMode"),
  rngStrength: document.getElementById("rngStrength"),
  valStrength: document.getElementById("valStrength"),

  btnResetTuning: document.getElementById("btnResetTuning"),
  rngSat: document.getElementById("rngSat"),
  valSat: document.getElementById("valSat"),
  rngContrast: document.getElementById("rngContrast"),
  valContrast: document.getElementById("valContrast"),
  rngBright: document.getElementById("rngBright"),
  valBright: document.getElementById("valBright"),
  rngGamma: document.getElementById("rngGamma"),
  valGamma: document.getElementById("valGamma"),
  rngWarmth: document.getElementById("rngWarmth"),
  valWarmth: document.getElementById("valWarmth"),
  rngSharpen: document.getElementById("rngSharpen"),
  valSharpen: document.getElementById("valSharpen"),

  deviceConfigPanel: document.getElementById("deviceConfigPanel"),
  selMount: document.getElementById("selMount"),
  selSyncMode: document.getElementById("selSyncMode"),
  numPollSec: document.getElementById("numPollSec"),
  chkLed: document.getElementById("chkLed"),
  btnSaveConfig: document.getElementById("btnSaveConfig"),
  btnRemoteWhite: document.getElementById("btnRemoteWhite"),
  btnRemoteTest: document.getElementById("btnRemoteTest"),
  lblDeviceFw: document.getElementById("lblDeviceFw"),
  lblHostedFw: document.getElementById("lblHostedFw"),
  btnTriggerOta: document.getElementById("btnTriggerOta"),

  onboardingBanner: document.getElementById("onboardingBanner"),
  onboardingTitle: document.getElementById("onboardingTitle"),
  onboardingDesc: document.getElementById("onboardingDesc"),
  onboardingControls: document.getElementById("onboardingControls"),
  inpRequestNote: document.getElementById("inpRequestNote"),
  btnRequestAccess: document.getElementById("btnRequestAccess"),

  btnManageUsers: document.getElementById("btnManageUsers"),
  pendingCountBadge: document.getElementById("pendingCountBadge"),
  usersModal: document.getElementById("usersModal"),
  usersModalBackdrop: document.getElementById("usersModalBackdrop"),
  btnCloseUsersModal: document.getElementById("btnCloseUsersModal"),
  pendingUsersList: document.getElementById("pendingUsersList"),
  approvedUsersList: document.getElementById("approvedUsersList"),

  tabWorkbench: document.getElementById("tabWorkbench"),
  tabLibrary: document.getElementById("tabLibrary"),
  libCountPill: document.getElementById("libCountPill"),
  workbenchBarRight: document.getElementById("workbenchBarRight"),
  workbenchView: document.getElementById("workbenchView"),
  libraryView: document.getElementById("libraryView"),
  favSectionCount: document.getElementById("favSectionCount"),
  recentSectionCount: document.getElementById("recentSectionCount"),
  favoritesGrid: document.getElementById("favoritesGrid"),
  recentGrid: document.getElementById("recentGrid"),

  algoGrid: document.getElementById("algoGrid"),
  perfBadge: document.getElementById("perfBadge"),
  btnDownloadPng: document.getElementById("btnDownloadPng"),
  btnSendFrame: document.getElementById("btnSendFrame"),
  authArea: document.getElementById("authArea"),
  btnGoogleSignIn: document.getElementById("btnGoogleSignIn"),
  telemetryBar: document.getElementById("telemetryBar"),
  deviceDot: document.getElementById("deviceDot"),
  deviceStateText: document.getElementById("deviceStateText"),

  modal: document.getElementById("inspectorModal"),
  modalBackdrop: document.getElementById("modalBackdrop"),
  modalTitle: document.getElementById("modalTitle"),
  modalSubtitle: document.getElementById("modalSubtitle"),
  modalCanvasWrap: document.getElementById("modalCanvasWrap"),
  modalCanvas: document.getElementById("modalCanvas"),
  btnToggleZoom1to1: document.getElementById("btnToggleZoom1to1"),
  btnCloseModal: document.getElementById("btnCloseModal"),
  toast: document.getElementById("toast")
};

const PIGMENT_BAR_HEX = ["#191E21", "#E8E8E2", "#B21318", "#EFDE44", "#125F20", "#2157BA"];
const PIGMENT_NAMES = ["Black", "White", "Red", "Yellow", "Green", "Blue"];

function showToast(msg, durationMs = 3600) {
  el.toast.textContent = msg;
  el.toast.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.toast.classList.add("hidden"), durationMs);
}

// -------------------- Built-in Synthetic Spectra 6 Test Artwork --------------------
function buildSampleSceneCanvas() {
  const c = document.createElement("canvas");
  c.width = 1600;
  c.height = 1200;
  const ctx = c.getContext("2d");

  // Sunset sky -> ocean gradient
  const sky = ctx.createLinearGradient(0, 0, 1600, 1200);
  sky.addColorStop(0.0, "#12358a");
  sky.addColorStop(0.32, "#2f74d0");
  sky.addColorStop(0.58, "#f4c84b");
  sky.addColorStop(0.82, "#d8432e");
  sky.addColorStop(1.0, "#1d4d2b");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 1600, 1200);

  // Warm sun & soft radial glow (tests smooth highlight gradients & yellow/red/white transitions)
  const sun = ctx.createRadialGradient(1120, 420, 30, 1120, 420, 420);
  sun.addColorStop(0, "#fffdf5");
  sun.addColorStop(0.3, "#ffe45e");
  sun.addColorStop(0.68, "rgba(235, 92, 40, 0.65)");
  sun.addColorStop(1, "rgba(235, 92, 40, 0)");
  ctx.fillStyle = sun;
  ctx.beginPath();
  ctx.arc(1120, 420, 420, 0, Math.PI * 2);
  ctx.fill();

  // Rolling layered mountains (tests dark green, navy, maroon, charcoal shadows)
  const layers = [
    { y: 690, amp: 110, freq: 0.0032, phase: 0.5, color: "#264e70" },
    { y: 810, amp: 95, freq: 0.0044, phase: 2.1, color: "#1c6435" },
    { y: 940, amp: 70, freq: 0.0055, phase: 4.0, color: "#182229" }
  ];
  for (const l of layers) {
    ctx.fillStyle = l.color;
    ctx.beginPath();
    ctx.moveTo(0, 1200);
    for (let x = 0; x <= 1600; x += 8) {
      const y = l.y + Math.sin(x * l.freq + l.phase) * l.amp + Math.cos(x * l.freq * 2.3) * (l.amp * 0.35);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(1600, 1200);
    ctx.closePath();
    ctx.fill();
  }

  // Color & Skin-Tone Portrait Spheres Card on the left (tests subtle shading + crisp UI edges)
  ctx.fillStyle = "rgba(246, 245, 240, 0.94)";
  ctx.beginPath();
  ctx.roundRect(70, 80, 560, 460, 22);
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = "#191E21";
  ctx.stroke();

  ctx.fillStyle = "#191E21";
  ctx.font = "bold 36px system-ui, sans-serif";
  ctx.fillText("Spectra 6 Dither Benchmark", 104, 142);
  ctx.font = "22px system-ui, sans-serif";
  ctx.fillStyle = "#3b4252";
  ctx.fillText("Drop any photo on the left to compare 6 algorithms", 104, 180);

  const spheres = [
    { x: 165, y: 300, hi: "#ffe3d3", mid: "#d99b78", lo: "#6e3b26", label: "Warm Skin" },
    { x: 345, y: 300, hi: "#ff9494", mid: "#d61f26", lo: "#4a070c", label: "Crimson" },
    { x: 525, y: 300, hi: "#9be8b0", mid: "#1c8c3b", lo: "#092e14", label: "Foliage" }
  ];
  for (const s of spheres) {
    const g = ctx.createRadialGradient(s.x - 24, s.y - 26, 8, s.x, s.y, 72);
    g.addColorStop(0, s.hi);
    g.addColorStop(0.55, s.mid);
    g.addColorStop(1, s.lo);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(s.x, s.y, 68, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#191E21";
    ctx.font = "bold 19px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(s.label, s.x, s.y + 98);
    ctx.textAlign = "left";
  }

  // Grayscale step wedge at bottom of card (great check for neutral gray vs color cast!)
  for (let i = 0; i <= 10; i++) {
    const v = Math.round((i / 10) * 255);
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.fillRect(104 + i * 44, 445, 44, 54);
  }
  ctx.strokeRect(104, 445, 484, 54);

  return c;
}

// Detect baked-in "fake PNG" grey/white checkerboard in top-left 32x32 corner of an opaque image
function detectFakeCheckerboard(img) {
  const w = Math.min(36, img.width);
  const h = Math.min(36, img.height);
  if (w < 12 || h < 12) return false;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0, w, h, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;

  let whiteCount = 0;
  let greyCount = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 245) return false; // Already has real alpha transparency
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (chroma > 18) return false; // Colored corner, not neutral grey/white checkerboard
    const avg = (r + g + b) / 3;
    if (avg >= 244) whiteCount++;
    else if (avg >= 180 && avg <= 232) greyCount++;
  }
  const total = w * h;
  return whiteCount > total * 0.22 && greyCount > total * 0.22;
}

// Flood-fill outer background / baked-in fake checkerboard from all 4 image edges -> true alpha=0
function getStrippedSourceCanvas(img) {
  if (cleanedSourceCache.src === img && cleanedSourceCache.stripped) {
    return cleanedSourceCache.stripped;
  }

  const w = img.width;
  const h = img.height;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);

  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  // Sample corner colors so solid non-checkerboard backgrounds can also be stripped cleanly
  const corners = [0, w - 1, (h - 1) * w, (h - 1) * w + (w - 1)].map((idx) => [
    d[idx * 4],
    d[idx * 4 + 1],
    d[idx * 4 + 2]
  ]);

  const matchesOuterBg = (pIdx) => {
    const o = pIdx * 4;
    if (d[o + 3] < 30) return true;
    const r = d[o], g = d[o + 1], b = d[o + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const chroma = maxC - minC;
    const luma = (r + g + b) / 3;

    // 1. Neutral white / light-grey checkerboard (handles JPEG compression artifacts too)
    if (chroma <= 28 && luma >= 155) return true;

    // 2. Matches any of the 4 outer corner colors closely
    for (let i = 0; i < 4; i++) {
      const dr = r - corners[i][0];
      const dg = g - corners[i][1];
      const db = b - corners[i][2];
      if (dr * dr + dg * dg + db * db <= 1200) return true;
    }
    return false;
  };

  const tryEnqueue = (idx) => {
    if (!visited[idx] && matchesOuterBg(idx)) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  // Seed flood-fill from all 4 outer borders
  for (let x = 0; x < w; x++) {
    tryEnqueue(x);
    tryEnqueue((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    tryEnqueue(y * w);
    tryEnqueue(y * w + (w - 1));
  }

  while (head < tail) {
    const curr = queue[head++];
    d[curr * 4 + 3] = 0; // Make transparent!

    const x = curr % w;
    const y = (curr / w) | 0;
    if (x > 0) tryEnqueue(curr - 1);
    if (x < w - 1) tryEnqueue(curr + 1);
    if (y > 0) tryEnqueue(curr - w);
    if (y < h - 1) tryEnqueue(curr + w);
  }

  // Soften 1px fringe on JPEG anti-aliased border pixels next to removed background
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (visited[idx]) continue;
      if (visited[idx - 1] || visited[idx + 1] || visited[idx - w] || visited[idx + w]) {
        const o = idx * 4;
        const r = d[o], g = d[o + 1], b = d[o + 2];
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        const luma = (r + g + b) / 3;
        if (chroma <= 36 && luma >= 140) {
          d[o + 3] = 90;
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
  cleanedSourceCache = { src: img, stripped: c };
  return c;
}

// -------------------- Rasterize Source Image to Target 1600x1200 / 1200x1600 --------------------
function rasterizeSourceToTarget() {
  const isLandscape = el.selAspect.value === "landscape";
  const targetW = isLandscape ? 1600 : 1200;
  const targetH = isLandscape ? 1200 : 1600;

  const offscreen = document.createElement("canvas");
  offscreen.width = targetW;
  offscreen.height = targetH;
  const ctx = offscreen.getContext("2d", { willReadFrequently: true });

  const activeImg =
    sourceImage && el.chkStripChecker.checked
      ? getStrippedSourceCanvas(sourceImage)
      : sourceImage;

  // Determine background / transparency fill color
  let matColor = el.selBgColor.value;
  if (matColor === "auto") {
    matColor = "#f2f2ec";
    if (activeImg) {
      const probe = document.createElement("canvas");
      probe.width = 1;
      probe.height = 1;
      const pctx = probe.getContext("2d");
      pctx.drawImage(activeImg, 0, 0, 1, 1);
      const px = pctx.getImageData(0, 0, 1, 1).data;
      if (px[3] > 200) {
        matColor = `rgb(${px[0]}, ${px[1]}, ${px[2]})`;
      }
    }
  }

  ctx.fillStyle = matColor;
  ctx.fillRect(0, 0, targetW, targetH);

  if (!activeImg) return { width: targetW, height: targetH, imageData: ctx.getImageData(0, 0, targetW, targetH) };

  const rot = ((sourceRotationDeg % 360) + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  const srcW = swapped ? activeImg.height : activeImg.width;
  const srcH = swapped ? activeImg.width : activeImg.height;

  const fitVal = el.selFit.value;
  const baseScale =
    fitVal === "cover"
      ? Math.max(targetW / srcW, targetH / srcH)
      : Math.min(targetW / srcW, targetH / srcH);

  const zoom = Number(el.rngZoom.value) / 100;
  const scale = baseScale * zoom;

  const drawW = srcW * scale;
  const drawH = srcH * scale;

  const extraX = Math.max(0, (drawW - targetW) / 2);
  const extraY = Math.max(0, (drawH - targetH) / 2);
  const panX = (Number(el.rngPanX.value) / 100) * extraX;
  const panY = (Number(el.rngPanY.value) / 100) * extraY;

  ctx.save();
  ctx.translate(targetW / 2 - panX, targetH / 2 - panY);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(activeImg, -activeImg.width / 2, -activeImg.height / 2);
  ctx.restore();

  return {
    width: targetW,
    height: targetH,
    imageData: ctx.getImageData(0, 0, targetW, targetH)
  };
}

function getSettings() {
  return {
    paletteMode: el.selPaletteMode.value,
    distanceMode: el.selDistanceMode.value,
    previewMode: el.selPreviewMode.value,
    ditherStrength: Number(el.rngStrength.value),
    saturation: Number(el.rngSat.value),
    contrast: Number(el.rngContrast.value),
    brightness: Number(el.rngBright.value),
    gamma: Number(el.rngGamma.value) / 100,
    warmth: Number(el.rngWarmth.value),
    sharpen: Number(el.rngSharpen.value)
  };
}

function scheduleDither(delayMs = 60) {
  clearTimeout(ditherTimer);
  ditherTimer = setTimeout(runDitherNow, delayMs);
}

function runDitherNow() {
  if (!sourceImage) return;
  const jobId = ++latestJobId;
  el.perfBadge.textContent = "Dithering 6 algorithms...";

  const { width, height, imageData } = rasterizeSourceToTarget();
  const settings = getSettings();

  worker.postMessage(
    {
      type: "PROCESS_ALL",
      jobId,
      rgbaBuffer: imageData.data.buffer,
      width,
      height,
      settings
    },
    [imageData.data.buffer]
  );
}

// -------------------- Worker Responses --------------------
worker.onerror = (err) => {
  console.error("Dither worker error:", err);
  el.perfBadge.textContent = `Worker error: ${err.message || "check console"}`;
};

worker.onmessage = (e) => {
  const msg = e.data;

  if (msg.type === "PROCESS_DONE") {
    if (msg.jobId !== latestJobId) return;
    el.perfBadge.textContent = `6× ${msg.width}×${msg.height} rendered in ${msg.elapsedMs} ms`;
    renderAlgoCards(msg.outputs, msg.width, msg.height);
  } else if (msg.type === "RECOLOR_DONE") {
    for (const item of msg.outputs) {
      const c = lastRenderedCanvases.get(item.id);
      if (!c) continue;
      const imgData = new ImageData(new Uint8ClampedArray(item.rgbaBuffer), msg.width, msg.height);
      c.getContext("2d").putImageData(imgData, 0, 0);
    }
  } else if (msg.type === "PACK_DONE") {
    if (pendingPackResolve) {
      pendingPackResolve(new Uint8Array(msg.packedBuffer));
      pendingPackResolve = null;
    }
  } else if (msg.type === "PACK_ERROR") {
    showToast(`Pack error: ${msg.error}`);
    pendingPackResolve = null;
  }
};

function renderAlgoCards(outputs, width, height) {
  const totalPixels = width * height;
  if (el.algoGrid.children.length === 0) {
    for (const item of outputs) {
      const card = document.createElement("div");
      card.className = "algo-card" + (item.id === selectedAlgoId ? " selected" : "");
      card.dataset.algoId = item.id;

      card.innerHTML = `
        <div class="card-canvas-box">
          <canvas width="${width}" height="${height}"></canvas>
        </div>
        <div class="card-footer">
          <div class="card-title-row">
            <div>
              <strong>${item.name}</strong>
              <div class="card-subtitle">${item.subtitle}</div>
            </div>
            <button class="btn btn-ghost btn-sm btn-inspect" type="button">Inspect 1:1</button>
          </div>
          <div class="pigment-bar" title="Spectra 6 pigment usage breakdown"></div>
        </div>
      `;

      card.addEventListener("click", (ev) => {
        if (ev.target.closest(".btn-inspect")) {
          openInspector(item.id, item.name, width, height);
          return;
        }
        selectAlgorithm(item.id);
      });
      card.addEventListener("dblclick", () => openInspector(item.id, item.name, width, height));

      el.algoGrid.appendChild(card);
    }
  }

  for (const item of outputs) {
    const card = el.algoGrid.querySelector(`[data-algo-id="${item.id}"]`);
    if (!card) continue;
    card.classList.toggle("selected", item.id === selectedAlgoId);

    const canvas = card.querySelector("canvas");
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const imgData = new ImageData(new Uint8ClampedArray(item.rgbaBuffer), width, height);
    canvas.getContext("2d").putImageData(imgData, 0, 0);
    lastRenderedCanvases.set(item.id, canvas);

    const bar = card.querySelector(".pigment-bar");
    bar.innerHTML = item.counts
      .map((cnt, idx) => {
        const pct = ((cnt / totalPixels) * 100).toFixed(1);
        return `<span style="width:${pct}%;background:${PIGMENT_BAR_HEX[idx]}" title="${PIGMENT_NAMES[idx]}: ${pct}%"></span>`;
      })
      .join("");
  }
}

function selectAlgorithm(algoId) {
  selectedAlgoId = algoId;
  for (const card of el.algoGrid.querySelectorAll(".algo-card")) {
    card.classList.toggle("selected", card.dataset.algoId === algoId);
  }
}

// -------------------- 1:1 Inspector Modal --------------------
function openInspector(algoId, name, width, height) {
  const srcCanvas = lastRenderedCanvases.get(algoId);
  if (!srcCanvas) return;
  selectAlgorithm(algoId);

  el.modalTitle.textContent = name;
  el.modalSubtitle.textContent = `${width}×${height} pixels`;
  el.modalCanvas.width = width;
  el.modalCanvas.height = height;
  el.modalCanvas.getContext("2d").drawImage(srcCanvas, 0, 0);
  el.modal.classList.remove("hidden");
}

el.btnToggleZoom1to1.addEventListener("click", () => {
  el.modalCanvasWrap.classList.toggle("actual-pixels");
});
el.btnCloseModal.addEventListener("click", () => el.modal.classList.add("hidden"));
el.modalBackdrop.addEventListener("click", () => el.modal.classList.add("hidden"));

// -------------------- Image Loading (File / DragDrop / Paste) --------------------
function loadFile(file) {
  if (!file || !file.type.startsWith("image/")) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    sourceImage = img;
    cleanedSourceCache = { src: null, stripped: null };
    sourceRotationDeg = 0;
    // Auto-detect baked-in fake PNG checkerboards!
    const hasFakeChecker = detectFakeCheckerboard(img);
    el.chkStripChecker.checked = hasFakeChecker;
    if (hasFakeChecker) {
      showToast("Detected baked-in checkerboard JPEG — enabled 'Remove outer BG' automatically!");
    }
    // Auto-match canvas aspect to photo aspect for convenience (keep landscape for square 1:1)
    el.selAspect.value = img.width >= img.height ? "landscape" : "portrait";
    scheduleDither(10);
  };
  img.src = url;
}

el.dropzone.addEventListener("click", () => el.fileInput.click());
el.fileInput.addEventListener("change", (e) => loadFile(e.target.files[0]));
el.dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  el.dropzone.classList.add("dragover");
});
el.dropzone.addEventListener("dragleave", () => el.dropzone.classList.remove("dragover"));
el.dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  el.dropzone.classList.remove("dragover");
  if (e.dataTransfer.files.length) loadFile(e.dataTransfer.files[0]);
});
window.addEventListener("paste", (e) => {
  for (const item of e.clipboardData?.items || []) {
    if (item.type.startsWith("image/")) {
      loadFile(item.getAsFile());
      break;
    }
  }
});

el.btnSampleScene.addEventListener("click", () => {
  sourceImage = buildSampleSceneCanvas();
  sourceRotationDeg = 0;
  el.selAspect.value = "landscape";
  scheduleDither(10);
});

el.btnRotateSrc.addEventListener("click", () => {
  sourceRotationDeg = (sourceRotationDeg + 90) % 360;
  scheduleDither(20);
});

// -------------------- Sliders & Controls Wiring --------------------
function bindRange(inputEl, labelEl, fmt = (v) => v, delay = 55) {
  const update = () => {
    labelEl.textContent = fmt(inputEl.value);
    scheduleDither(delay);
  };
  inputEl.addEventListener("input", update);
}

bindRange(el.rngZoom, el.valZoom, (v) => `${v}%`);
bindRange(el.rngPanX, el.valPanX, (v) => `${v}%`);
bindRange(el.rngPanY, el.valPanY, (v) => `${v}%`);
bindRange(el.rngStrength, el.valStrength, (v) => `${v}%`);
bindRange(el.rngSat, el.valSat, (v) => `${v}%`);
bindRange(el.rngContrast, el.valContrast, (v) => (Number(v) > 0 ? `+${v}` : v));
bindRange(el.rngBright, el.valBright, (v) => (Number(v) > 0 ? `+${v}` : v));
bindRange(el.rngGamma, el.valGamma, (v) => (Number(v) / 100).toFixed(2));
bindRange(el.rngWarmth, el.valWarmth, (v) => (Number(v) > 0 ? `+${v}` : v));
bindRange(el.rngSharpen, el.valSharpen, (v) => `${v}%`);

for (const sel of [el.selAspect, el.selFit, el.selBgColor, el.chkStripChecker, el.selPaletteMode, el.selDistanceMode]) {
  sel.addEventListener("change", () => scheduleDither(15));
}

// Instant recolor when only toggling paper simulation vs vivid digital swatches!
el.selPreviewMode.addEventListener("change", () => {
  worker.postMessage({ type: "RECOLOR_PREVIEW", previewMode: el.selPreviewMode.value });
  if (activeViewTab === "library") {
    renderLibraryLists();
  }
});

// -------------------- Stage View Tabs (Dither Studio vs Saved Library) --------------------
function switchStageTab(tab) {
  activeViewTab = tab;
  const isWorkbench = tab === "workbench";
  el.tabWorkbench.classList.toggle("active", isWorkbench);
  el.tabLibrary.classList.toggle("active", !isWorkbench);
  el.workbenchBarRight.classList.toggle("hidden", !isWorkbench);
  el.workbenchView.classList.toggle("hidden", !isWorkbench);
  el.libraryView.classList.toggle("hidden", isWorkbench);
  if (!isWorkbench) {
    renderLibraryLists();
  }
}

el.tabWorkbench.addEventListener("click", () => switchStageTab("workbench"));
el.tabLibrary.addEventListener("click", () => switchStageTab("library"));

el.btnResetTuning.addEventListener("click", () => {
  el.rngSat.value = 128; el.valSat.textContent = "128%";
  el.rngContrast.value = 6; el.valContrast.textContent = "+6";
  el.rngBright.value = 0; el.valBright.textContent = "0";
  el.rngGamma.value = 100; el.valGamma.textContent = "1.00";
  el.rngWarmth.value = 0; el.valWarmth.textContent = "0";
  el.rngSharpen.value = 15; el.valSharpen.textContent = "15%";
  scheduleDither(15);
});

// Download lossless PNG of selected algorithm
el.btnDownloadPng.addEventListener("click", () => {
  const c = lastRenderedCanvases.get(selectedAlgoId);
  if (!c) return;
  c.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `spectra6_${selectedAlgoId}_${c.width}x${c.height}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, "image/png");
});

// -------------------- Zlib Compression & Base64 Helpers --------------------
async function zlibCompressBytes(uint8Arr) {
  const cs = new CompressionStream("deflate"); // RFC 1950 zlib format (header + deflate + adler32)
  const writer = cs.writable.getWriter();
  writer.write(uint8Arr);
  writer.close();
  const compressedBuf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(compressedBuf);
}

async function zlibDecompressBytes(uint8Arr) {
  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  writer.write(uint8Arr);
  writer.close();
  const rawBuf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(rawBuf);
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Reconstruct exact 1600x1200 / 1200x1600 pixel canvas from the 4bpp zlib device blob!
const NIBBLE_TO_PAL_IDX = new Uint8Array(16);
NIBBLE_TO_PAL_IDX.fill(1); // Default White
NIBBLE_TO_PAL_IDX[0x0F] = 0; // Black
NIBBLE_TO_PAL_IDX[0x00] = 1; // White
NIBBLE_TO_PAL_IDX[0x06] = 2; // Red
NIBBLE_TO_PAL_IDX[0x0B] = 3; // Yellow
NIBBLE_TO_PAL_IDX[0x02] = 4; // Green
NIBBLE_TO_PAL_IDX[0x0D] = 5; // Blue

const UNPACK_PAPER_SWATCHES = [
  [25, 30, 33],
  [232, 232, 226],
  [178, 19, 24],
  [239, 222, 68],
  [18, 95, 32],
  [33, 87, 186]
];
const UNPACK_DIGITAL_SWATCHES = [
  [0, 0, 0],
  [255, 255, 255],
  [225, 20, 20],
  [255, 235, 0],
  [0, 180, 40],
  [0, 85, 235]
];

async function unpackZlibBlobToCanvas(imageId, zlibB64, mount = "landscape_left", previewMode = "paper") {
  const cacheKey = `${imageId}:${previewMode}`;
  if (unpackedCanvasCache.has(cacheKey)) {
    return unpackedCanvasCache.get(cacheKey);
  }

  const packed = await zlibDecompressBytes(base64ToUint8(zlibB64));
  const isLandscape = mount === "landscape_left" || mount === "landscape_right";
  const outW = isLandscape ? 1600 : 1200;
  const outH = isLandscape ? 1200 : 1600;

  const swatches = previewMode === "paper" ? UNPACK_PAPER_SWATCHES : UNPACK_DIGITAL_SWATCHES;
  const rgba = new Uint8ClampedArray(outW * outH * 4);

  let dstOff = 0;
  for (let dy = 0; dy < outH; dy++) {
    for (let dx = 0; dx < outW; dx++) {
      let bx, by;
      if (mount === "landscape_left") {
        bx = dy;
        by = 1599 - dx;
      } else if (mount === "landscape_right") {
        bx = 1199 - dy;
        by = dx;
      } else if (mount === "portrait_bottom") {
        bx = 1199 - dx;
        by = 1599 - dy;
      } else {
        bx = dx;
        by = dy;
      }

      const byteIdx = (by * 1200 + bx) >> 1;
      const b = packed[byteIdx];
      const nibble = (bx & 1) === 0 ? (b >> 4) & 0x0F : b & 0x0F;
      const c = swatches[NIBBLE_TO_PAL_IDX[nibble]];

      rgba[dstOff] = c[0];
      rgba[dstOff + 1] = c[1];
      rgba[dstOff + 2] = c[2];
      rgba[dstOff + 3] = 255;
      dstOff += 4;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  canvas.getContext("2d").putImageData(new ImageData(rgba, outW, outH), 0, 0);
  unpackedCanvasCache.set(cacheKey, canvas);
  return canvas;
}

// Lightweight IndexedDB cache so previously viewed library blobs cost 0 KB download on reload
function openBlobIdb() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open("spectra6_library_cache", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("blobs");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

async function getCachedOrRemoteBlob(imageId) {
  if (blobMemCache.has(imageId)) return blobMemCache.get(imageId);

  const idb = await openBlobIdb();
  if (idb) {
    const cached = await new Promise((res) => {
      const tx = idb.transaction("blobs", "readonly");
      const r = tx.objectStore("blobs").get(imageId);
      r.onsuccess = () => res(r.result || null);
      r.onerror = () => res(null);
    });
    if (cached && cached.zlibB64) {
      blobMemCache.set(imageId, cached);
      return cached;
    }
  }

  if (!fbDb || !fbModules) return null;
  const { dbMod } = fbModules;
  const [zSnap, mSnap] = await Promise.all([
    dbMod.get(dbMod.ref(fbDb, `image_blobs/${imageId}/zlibB64`)),
    dbMod.get(dbMod.ref(fbDb, `image_blobs/${imageId}/meta`))
  ]);
  const zlibB64 = zSnap.val();
  const meta = mSnap.val() || {};
  if (zlibB64 && typeof zlibB64 === "string") {
    const obj = { zlibB64, mount: meta.mount || "landscape_left", algo: meta.algo || "atkinson" };
    await saveBlobToLocalCache(imageId, obj);
    return obj;
  }
  return null;
}

async function saveBlobToLocalCache(imageId, blobObj) {
  blobMemCache.set(imageId, blobObj);
  const idb = await openBlobIdb();
  if (!idb) return;
  try {
    const tx = idb.transaction("blobs", "readwrite");
    tx.objectStore("blobs").put(blobObj, imageId);
  } catch (_) {}
}

function requestPackedFrame(algoId, mount) {
  return new Promise((resolve) => {
    pendingPackResolve = resolve;
    worker.postMessage({ type: "PACK_FRAME", algoId, mount });
  });
}

// -------------------- Firebase Google Auth + RTDB Sync --------------------
const isFirebaseConfigured =
  firebaseConfig.apiKey &&
  !firebaseConfig.apiKey.startsWith("PASTE_") &&
  !firebaseConfig.databaseURL.includes("YOUR_PROJECT_ID");

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isAdminUser(user) {
  return Boolean(user?.email && user.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
}

async function initFirebaseIfConfigured() {
  if (!isFirebaseConfigured) {
    el.btnGoogleSignIn.textContent = "Setup Firebase Keys";
    el.btnGoogleSignIn.addEventListener("click", () => {
      showToast("Paste your Firebase project keys into web/firebase-config.js first (see FIREBASE_SETUP.md).");
    });
    return;
  }

  try {
    const [appMod, authMod, dbMod] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js"),
      import("https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js")
    ]);

    const app = appMod.initializeApp(firebaseConfig);
    fbAuth = authMod.getAuth(app);
    fbDb = dbMod.getDatabase(app);
    fbModules = { authMod, dbMod };

    el.deviceStateText.textContent = "Sign in with Google to connect to EE02";

    el.btnGoogleSignIn.addEventListener("click", async () => {
      try {
        const provider = new authMod.GoogleAuthProvider();
        await authMod.signInWithPopup(fbAuth, provider);
      } catch (err) {
        showToast(`Google Sign-In failed: ${err.message}`);
      }
    });

    authMod.onAuthStateChanged(fbAuth, (user) => {
      currentUser = user;
      if (!user) {
        currentUserRole = "none";
        applyRolePermissionsUi();
        return;
      }

      if (isAdminUser(user)) {
        currentUserRole = "admin";
        applyRolePermissionsUi();
        ensureApprovedSessionListeners();
        subscribeAdminUserLists();
      } else {
        watchGuestAccessState(user);
      }
    });
  } catch (err) {
    console.error("Firebase init error:", err);
    el.deviceStateText.textContent = `Firebase error: ${err.message}`;
  }
}

function ensureApprovedSessionListeners() {
  if (!telemetrySubscribed) {
    telemetrySubscribed = true;
    subscribeDeviceTelemetry();
  }
  if (!gallerySubscribed) {
    gallerySubscribed = true;
    subscribeGalleryLists();
  }
  loadExistingDeviceConfig();
}

function watchGuestAccessState(user) {
  const { dbMod } = fbModules;
  let isGuestApproved = false;
  let hasPendingReq = false;
  let prevRole = currentUserRole;

  const recompute = () => {
    if (isGuestApproved) {
      currentUserRole = "guest";
      if (prevRole === "pending") {
        showToast("Access approved! You can now push images to the E-Ink Frame.", 5000);
      }
      ensureApprovedSessionListeners();
    } else if (hasPendingReq) {
      currentUserRole = "pending";
      el.deviceStateText.textContent = "Waiting for Admin approval...";
    } else {
      currentUserRole = "unapproved";
      el.deviceStateText.textContent = "Request guest access to send images";
    }
    prevRole = currentUserRole;
    applyRolePermissionsUi();
  };

  dbMod.onValue(dbMod.ref(fbDb, `users/${user.uid}`), (snap) => {
    const val = snap.val();
    isGuestApproved = Boolean(val && val.role === "guest");
    recompute();
  });

  dbMod.onValue(dbMod.ref(fbDb, `access_requests/${user.uid}`), (snap) => {
    hasPendingReq = snap.exists();
    recompute();
  });
}

function applyRolePermissionsUi() {
  const user = currentUser;
  const isAdmin = currentUserRole === "admin";
  const canSend = isAdmin || currentUserRole === "guest";

  el.btnSendFrame.disabled = !canSend;
  el.btnSendFrame.title = canSend
    ? "Pack, compress, and push to the 13.3\" Spectra 6 display"
    : user
    ? "Guest approval required to push to the frame"
    : "Sign in with Google to push to EE02";

  // Device settings & hardware commands are strictly Admin-only
  el.deviceConfigPanel.classList.toggle("hidden", !isAdmin);
  el.btnManageUsers.classList.toggle("hidden", !isAdmin);
  el.btnSaveConfig.disabled = !isAdmin;
  el.btnRemoteWhite.disabled = !isAdmin;
  el.btnRemoteTest.disabled = !isAdmin;
  updateOtaPanelUi();

  // Onboarding banner for unapproved / pending visitors
  if (currentUserRole === "unapproved") {
    el.onboardingBanner.className = "onboarding-banner";
    el.onboardingTitle.textContent = "Want to send images to this E-Ink Frame?";
    el.onboardingDesc.textContent =
      "You can test all 6 dithering tools right now. Request guest access to push artwork to the display.";
    el.onboardingControls.classList.remove("hidden");
  } else if (currentUserRole === "pending") {
    el.onboardingBanner.className = "onboarding-banner pending";
    el.onboardingTitle.textContent = "Access Request Sent — Waiting for Admin Approval";
    el.onboardingDesc.textContent =
      "Keep this tab open or check back soon — your 'Send Selected to E-Ink' button unlocks automatically once approved!";
    el.onboardingControls.classList.add("hidden");
  } else {
    el.onboardingBanner.classList.add("hidden");
  }

  // Top-right user badge
  if (user) {
    const roleLabel =
      isAdmin ? "Admin" : currentUserRole === "guest" ? "Guest" : currentUserRole === "pending" ? "Pending" : "Visitor";
    const roleClass =
      isAdmin ? "admin" : currentUserRole === "guest" ? "guest" : "pending";

    el.authArea.innerHTML = `
      <div class="user-pill">
        <span class="role-chip ${roleClass}">${roleLabel}</span>
        <span>${escapeHtml(user.email)}</span>
        <button id="btnSignOut" class="btn-link">Sign out</button>
      </div>
    `;
    document.getElementById("btnSignOut").addEventListener("click", () => {
      fbModules.authMod.signOut(fbAuth);
      location.reload();
    });
  }
}

// Guest submits an access request
el.btnRequestAccess.addEventListener("click", async () => {
  if (!currentUser || !fbDb) return;
  el.btnRequestAccess.disabled = true;
  try {
    const { dbMod } = fbModules;
    const note = el.inpRequestNote.value.trim();
    await dbMod.set(dbMod.ref(fbDb, `access_requests/${currentUser.uid}`), {
      email: currentUser.email,
      displayName: currentUser.displayName || "",
      note,
      requestedAt: Date.now()
    });
    showToast("Access request sent to Admin!");
  } catch (err) {
    showToast(`Failed to send request: ${err.message}`);
  } finally {
    el.btnRequestAccess.disabled = false;
  }
});

// -------------------- Admin User Onboarding & Access Management --------------------
el.btnManageUsers.addEventListener("click", () => el.usersModal.classList.remove("hidden"));
el.btnCloseUsersModal.addEventListener("click", () => el.usersModal.classList.add("hidden"));
el.usersModalBackdrop.addEventListener("click", () => el.usersModal.classList.add("hidden"));

function subscribeAdminUserLists() {
  const { dbMod } = fbModules;

  // 1. Live Pending Access Requests
  dbMod.onValue(dbMod.ref(fbDb, "access_requests"), (snap) => {
    const reqs = snap.val() || {};
    const entries = Object.entries(reqs).sort((a, b) => (b[1].requestedAt || 0) - (a[1].requestedAt || 0));

    if (entries.length > 0) {
      el.pendingCountBadge.textContent = String(entries.length);
      el.pendingCountBadge.classList.remove("hidden");
      if (entries.length > lastKnownPendingCount) {
        showToast(`${entries.length} pending user access request(s) — click 'Users' in top bar to review!`);
      }
    } else {
      el.pendingCountBadge.classList.add("hidden");
    }
    lastKnownPendingCount = entries.length;

    if (entries.length === 0) {
      el.pendingUsersList.innerHTML = `<p class="empty-note">No pending requests.</p>`;
      return;
    }

    el.pendingUsersList.innerHTML = entries
      .map(([uid, info]) => {
        const when = info.requestedAt ? new Date(info.requestedAt).toLocaleString() : "";
        const namePart = info.displayName ? `${escapeHtml(info.displayName)} (${escapeHtml(info.email)})` : escapeHtml(info.email);
        const noteHtml = info.note ? `<span class="user-note">"${escapeHtml(info.note)}"</span>` : "";
        return `
          <div class="user-row" data-uid="${escapeHtml(uid)}">
            <div class="user-meta">
              <strong>${namePart}</strong>
              ${noteHtml}
              <span>Requested ${escapeHtml(when)}</span>
            </div>
            <div class="user-actions">
              <button class="btn btn-primary btn-sm btn-approve-user">Approve</button>
              <button class="btn btn-danger-ghost btn-sm btn-dismiss-user">Dismiss</button>
            </div>
          </div>
        `;
      })
      .join("");

    for (const row of el.pendingUsersList.querySelectorAll(".user-row")) {
      const uid = row.dataset.uid;
      const info = reqs[uid];
      row.querySelector(".btn-approve-user").addEventListener("click", () => approveGuestUser(uid, info));
      row.querySelector(".btn-dismiss-user").addEventListener("click", () => dismissAccessRequest(uid));
    }
  });

  // 2. Live Approved Guests List
  dbMod.onValue(dbMod.ref(fbDb, "users"), (snap) => {
    const users = snap.val() || {};
    const entries = Object.entries(users).sort((a, b) => (b[1].approvedAt || 0) - (a[1].approvedAt || 0));

    if (entries.length === 0) {
      el.approvedUsersList.innerHTML = `<p class="empty-note">No guests approved yet.</p>`;
      return;
    }

    el.approvedUsersList.innerHTML = entries
      .map(([uid, info]) => {
        const when = info.approvedAt ? new Date(info.approvedAt).toLocaleDateString() : "";
        const namePart = info.displayName ? `${escapeHtml(info.displayName)} (${escapeHtml(info.email)})` : escapeHtml(info.email);
        return `
          <div class="user-row" data-uid="${escapeHtml(uid)}">
            <div class="user-meta">
              <strong>${namePart}</strong>
              <span>Guest • Approved ${escapeHtml(when)}</span>
            </div>
            <div class="user-actions">
              <button class="btn btn-danger-ghost btn-sm btn-revoke-user">Revoke</button>
            </div>
          </div>
        `;
      })
      .join("");

    for (const row of el.approvedUsersList.querySelectorAll(".user-row")) {
      const uid = row.dataset.uid;
      row.querySelector(".btn-revoke-user").addEventListener("click", () => revokeGuestUser(uid, users[uid]?.email));
    }
  });
}

async function approveGuestUser(uid, info) {
  const { dbMod } = fbModules;
  try {
    await dbMod.set(dbMod.ref(fbDb, `users/${uid}`), {
      email: info.email || "",
      displayName: info.displayName || "",
      role: "guest",
      approvedAt: Date.now(),
      approvedBy: currentUser.email
    });
    await dbMod.remove(dbMod.ref(fbDb, `access_requests/${uid}`));
    showToast(`Approved ${info.email} as Guest!`);
  } catch (err) {
    showToast(`Approval failed: ${err.message}`);
  }
}

async function dismissAccessRequest(uid) {
  const { dbMod } = fbModules;
  try {
    await dbMod.remove(dbMod.ref(fbDb, `access_requests/${uid}`));
    showToast("Dismissed access request.");
  } catch (err) {
    showToast(`Dismiss failed: ${err.message}`);
  }
}

async function revokeGuestUser(uid, email) {
  const { dbMod } = fbModules;
  try {
    await dbMod.remove(dbMod.ref(fbDb, `users/${uid}`));
    showToast(`Revoked access for ${email || uid}.`);
  } catch (err) {
    showToast(`Revoke failed: ${err.message}`);
  }
}

let latestTelemetry = null;
let serverTimeOffsetMs = 0;
let telemetryTickerId = null;

function formatDurationShort(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  if (s < 60) return `${s}s`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${String(rem).padStart(2, "0")}s`;
  }
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}m`;
  }
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return `${d}d ${h}h`;
}

function renderTelemetryStatusBar() {
  const t = latestTelemetry;
  if (!t) return;

  const bat = t.batteryV ? `${Number(t.batteryV).toFixed(2)}V` : "";
  const rssi = t.rssi ? `${t.rssi} dBm` : "";
  const fw = t.fwVersion ? `v${t.fwVersion}` : "";
  const hwMeta = [fw, bat, rssi].filter(Boolean).join(" ");
  const statusStr = t.status || "Online";
  const isActivelyWorking =
    statusStr.toLowerCase().includes("ota") ||
    statusStr.toLowerCase().includes("refresh") ||
    statusStr.toLowerCase().includes("download") ||
    statusStr.toLowerCase().includes("clearing") ||
    statusStr.toLowerCase().includes("drawing");

  updateOtaPanelUi();

  // Backwards-compatible display if device hasn't been reflashed with server-timestamp telemetry yet
  if (!t.lastSeenAt) {
    el.telemetryBar.classList.remove("missed");
    el.deviceDot.className = "status-dot " + (isActivelyWorking ? "busy" : "online");
    el.deviceStateText.textContent = `EE02: ${statusStr}${hwMeta ? ` • ${hwMeta}` : ""}`;
    return;
  }

  const nowMs = Date.now() + serverTimeOffsetMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - Number(t.lastSeenAt)) / 1000));
  const seenText = elapsedSec < 3 ? "just now" : `${formatDurationShort(elapsedSec)} ago`;

  const devMode = t.mode || el.selSyncMode.value || "realtime";
  // Realtime SSE mode sends a heartbeat every 120s; interval / deep_sleep checks every pollIntervalSec
  const expectedSec =
    devMode === "realtime"
      ? 120
      : Math.max(30, Number(t.pollIntervalSec) || Number(el.numPollSec.value) || 900);

  // Grace buffer covers Wi-Fi reconnect + up to ~35s full e-ink refresh cycle before declaring a missed check-in
  const graceSec = 60;

  if (isActivelyWorking && elapsedSec <= graceSec) {
    el.telemetryBar.classList.remove("missed");
    el.deviceDot.className = "status-dot busy";
    el.deviceStateText.textContent = `EE02: ${statusStr} • Seen ${seenText}${hwMeta ? ` • ${hwMeta}` : ""}`;
    return;
  }

  if (elapsedSec <= expectedSec) {
    const nextInSec = expectedSec - elapsedSec;
    const nextLabel = devMode === "realtime" ? "Next heartbeat" : "Next check-in";
    el.telemetryBar.classList.remove("missed");
    el.deviceDot.className = "status-dot online";
    el.deviceStateText.textContent =
      `EE02: ${statusStr} • Seen ${seenText} • ${nextLabel} in ${formatDurationShort(nextInSec)}${hwMeta ? ` • ${hwMeta}` : ""}`;
  } else if (elapsedSec <= expectedSec + graceSec) {
    el.telemetryBar.classList.remove("missed");
    el.deviceDot.className = "status-dot busy";
    el.deviceStateText.textContent =
      `EE02: Check-in due now... • Last seen ${seenText}${hwMeta ? ` • ${hwMeta}` : ""}`;
  } else {
    const overdueSec = elapsedSec - expectedSec;
    el.telemetryBar.classList.add("missed");
    el.deviceDot.className = "status-dot missed";
    el.deviceStateText.textContent =
      `EE02: Missed check-in (overdue by ${formatDurationShort(overdueSec)}) • Last seen ${seenText}${bat ? ` • ${bat}` : ""}`;
  }
}

function subscribeDeviceTelemetry() {
  const { dbMod } = fbModules;

  // Sync local clock skew against Firebase server time so countdowns are accurate across any device clock
  dbMod.onValue(dbMod.ref(fbDb, ".info/serverTimeOffset"), (snap) => {
    serverTimeOffsetMs = Number(snap.val()) || 0;
    renderTelemetryStatusBar();
  });

  const telRef = dbMod.ref(fbDb, `devices/${DEVICE_ID}/telemetry`);
  dbMod.onValue(
    telRef,
    (snap) => {
      const t = snap.val();
      if (!t) {
        latestTelemetry = null;
        el.telemetryBar.classList.remove("missed");
        el.deviceDot.className = "status-dot";
        el.deviceStateText.textContent = "Waiting for EE02 first boot...";
        return;
      }
      latestTelemetry = t;

      if (t.activeImageId) {
        const prevBase = activeFrameBaseId;
        activeFrameBaseId = String(t.activeImageId).split("__r")[0];
        if (prevBase !== activeFrameBaseId && activeViewTab === "library") {
          renderLibraryLists();
        }
      }

      renderTelemetryStatusBar();
      if (!telemetryTickerId) {
        telemetryTickerId = setInterval(renderTelemetryStatusBar, 1000);
      }
    },
    (err) => {
      el.telemetryBar.classList.remove("missed");
      el.deviceDot.className = "status-dot";
      el.deviceStateText.textContent = `Telemetry unavailable (${err.code})`;
    }
  );
}

async function loadExistingDeviceConfig() {
  const { dbMod } = fbModules;
  try {
    const snap = await dbMod.get(dbMod.ref(fbDb, `devices/${DEVICE_ID}/control/config`));
    const cfg = snap.val();
    if (!cfg) return;
    if (cfg.mount) el.selMount.value = cfg.mount;
    if (cfg.mode) el.selSyncMode.value = cfg.mode;
    if (cfg.pollIntervalSec) el.numPollSec.value = cfg.pollIntervalSec;
    if (typeof cfg.ledEnabled === "boolean") el.chkLed.checked = cfg.ledEnabled;
  } catch (_) {}
}

function getDeviceConfigObject() {
  return {
    mount: el.selMount.value,
    mode: el.selSyncMode.value,
    pollIntervalSec: Math.max(30, Number(el.numPollSec.value) || 900),
    ledEnabled: el.chkLed.checked
  };
}

// -------------------- Saved Library (Normalized image_blobs + Link-Only Lists) --------------------
const imageMetaMap = new Map();      // imageId -> { imageId, label, algo, mount, rawBytes, compressedBytes, createdAt, createdBy }
const metaUnsubscribers = new Map(); // imageId -> unsubscribe fn
let currentPointerObj = null;        // /images/current -> { imageId, setAt, setBy }
let didRunLegacyMigration = false;

function syncImageMetaWatchers() {
  if (!fbDb || !fbModules) return;
  const { dbMod } = fbModules;

  const activeIds = new Set([
    ...Object.keys(recentItemsMap),
    ...Object.keys(favoriteItemsMap),
    ...(currentPointerObj?.imageId ? [currentPointerObj.imageId] : [])
  ]);

  // Detach removed IDs
  for (const [id, unsub] of metaUnsubscribers.entries()) {
    if (!activeIds.has(id)) {
      unsub();
      metaUnsubscribers.delete(id);
      imageMetaMap.delete(id);
    }
  }

  // Subscribe ONLY to lightweight ~200B /image_blobs/{id}/meta (never pulls 250KB zlibB64!)
  for (const id of activeIds) {
    if (metaUnsubscribers.has(id)) continue;
    const metaRef = dbMod.ref(fbDb, `image_blobs/${id}/meta`);
    const unsub = dbMod.onValue(metaRef, (snap) => {
      const m = snap.val();
      if (m) {
        imageMetaMap.set(id, m);
      } else {
        imageMetaMap.delete(id);
      }
      if (activeViewTab === "library") {
        renderLibraryLists();
      }
    });
    metaUnsubscribers.set(id, unsub);
  }
}

// Seamless 1-time upgrade of any pre-normalization records in RTDB (Admin only)
async function migrateLegacySchemaIfNeeded() {
  if (didRunLegacyMigration || currentUserRole !== "admin" || !fbDb) return;
  didRunLegacyMigration = true;

  const { dbMod } = fbModules;
  try {
    const [curSnap, recSnap, favSnap] = await Promise.all([
      dbMod.get(dbMod.ref(fbDb, "images/current")),
      dbMod.get(dbMod.ref(fbDb, "gallery/recent")),
      dbMod.get(dbMod.ref(fbDb, "gallery/favorites"))
    ]);

    const cur = curSnap.val();
    const rec = recSnap.val() || {};
    const fav = favSnap.val() || {};

    // 1. If /images/current still holds legacy inline zlibB64, move image data to /image_blobs/{baseId} and convert to link
    if (cur && cur.zlibB64 && cur.imageId) {
      const baseId = String(cur.imageId).split("__r")[0];
      const existingBlob = (await dbMod.get(dbMod.ref(fbDb, `image_blobs/${baseId}`))).val();
      if (!existingBlob || !existingBlob.meta) {
        const compBytes = cur.compressedBytes || Math.round((cur.zlibB64.length * 3) / 4);
        await dbMod.set(dbMod.ref(fbDb, `image_blobs/${baseId}`), {
          meta: {
            imageId: baseId,
            label: existingBlob?.meta?.label || "",
            algo: cur.algo || existingBlob?.algo || "atkinson",
            mount: cur.mount || existingBlob?.mount || "landscape_left",
            rawBytes: 960000,
            compressedBytes: compBytes,
            createdAt: cur.updatedAt || Date.now(),
            createdBy: cur.updatedBy || currentUser.email
          },
          zlibB64: cur.zlibB64
        });
      }
      await dbMod.set(dbMod.ref(fbDb, "images/current"), {
        imageId: baseId,
        setAt: cur.updatedAt || Date.now(),
        setBy: cur.updatedBy || currentUser.email
      });
      if (!rec[baseId]) {
        await dbMod.set(dbMod.ref(fbDb, `gallery/recent/${baseId}`), {
          imageId: baseId,
          sentAt: cur.updatedAt || Date.now(),
          sentBy: cur.updatedBy || currentUser.email
        });
      }
    }

    // 2. Normalize any legacy gallery/recent & gallery/favorites entries that still store image metadata directly
    const legacyIds = new Set([...Object.keys(rec), ...Object.keys(fav)]);
    for (const id of legacyIds) {
      const rItem = rec[id];
      const fItem = fav[id];
      const needsRecTrim = rItem && (!rItem.sentAt || "algo" in rItem || "mount" in rItem);
      const needsFavTrim = fItem && ("algo" in fItem || "mount" in fItem || "createdAt" in fItem);

      const metaSnap = await dbMod.get(dbMod.ref(fbDb, `image_blobs/${id}/meta`));
      if (!metaSnap.exists()) {
        const rawBlobSnap = await dbMod.get(dbMod.ref(fbDb, `image_blobs/${id}`));
        const rawBlob = rawBlobSnap.val();
        if (rawBlob && rawBlob.zlibB64) {
          const src = fItem || rItem || {};
          await dbMod.set(dbMod.ref(fbDb, `image_blobs/${id}`), {
            meta: {
              imageId: id,
              label: src.label || "",
              algo: rawBlob.algo || src.algo || "atkinson",
              mount: rawBlob.mount || src.mount || "landscape_left",
              rawBytes: 960000,
              compressedBytes: src.compressedBytes || Math.round((rawBlob.zlibB64.length * 3) / 4),
              createdAt: src.createdAt || src.sentAt || Date.now(),
              createdBy: src.createdBy || src.sentBy || currentUser.email
            },
            zlibB64: rawBlob.zlibB64
          });
        }
      }

      if (needsRecTrim) {
        await dbMod.set(dbMod.ref(fbDb, `gallery/recent/${id}`), {
          imageId: id,
          sentAt: rItem.sentAt || rItem.createdAt || Date.now(),
          sentBy: rItem.sentBy || rItem.createdBy || currentUser.email
        });
      }
      if (needsFavTrim) {
        await dbMod.set(dbMod.ref(fbDb, `gallery/favorites/${id}`), {
          imageId: id,
          favoritedAt: fItem.favoritedAt || fItem.createdAt || Date.now(),
          favoritedBy: fItem.favoritedBy || fItem.createdBy || currentUser.email
        });
      }
    }
  } catch (e) {
    console.warn("Legacy schema check note:", e);
  }
}

function subscribeGalleryLists() {
  const { dbMod } = fbModules;

  migrateLegacySchemaIfNeeded();

  dbMod.onValue(dbMod.ref(fbDb, "images/current"), (snap) => {
    currentPointerObj = snap.val() || null;
    syncImageMetaWatchers();
    if (activeViewTab === "library") renderLibraryLists();
  });

  dbMod.onValue(dbMod.ref(fbDb, "gallery/recent"), (snap) => {
    recentItemsMap = snap.val() || {};
    syncImageMetaWatchers();
    updateLibraryCounters();
    if (activeViewTab === "library") renderLibraryLists();
  });

  dbMod.onValue(dbMod.ref(fbDb, "gallery/favorites"), (snap) => {
    favoriteItemsMap = snap.val() || {};
    syncImageMetaWatchers();
    updateLibraryCounters();
    if (activeViewTab === "library") renderLibraryLists();
  });
}

function updateLibraryCounters() {
  const favCount = Object.keys(favoriteItemsMap).length;
  const recCount = Object.keys(recentItemsMap).length;
  const uniqueTotal = new Set([...Object.keys(favoriteItemsMap), ...Object.keys(recentItemsMap)]).size;
  el.libCountPill.textContent = favCount > 0 ? `★ ${favCount} • ${recCount}` : String(uniqueTotal);
  el.favSectionCount.textContent = String(favCount);
  el.recentSectionCount.textContent = `${recCount} / ${MAX_RECENT_ITEMS}`;
}

async function pruneOldRecentItems() {
  const { dbMod } = fbModules;
  const [recSnap, favSnap, curSnap] = await Promise.all([
    dbMod.get(dbMod.ref(fbDb, "gallery/recent")),
    dbMod.get(dbMod.ref(fbDb, "gallery/favorites")),
    dbMod.get(dbMod.ref(fbDb, "images/current"))
  ]);
  const rec = recSnap.val() || {};
  const fav = favSnap.val() || {};
  const curId = curSnap.val()?.imageId || "";

  const sorted = Object.values(rec).sort((a, b) => (b.sentAt || b.createdAt || 0) - (a.sentAt || a.createdAt || 0));
  if (sorted.length <= MAX_RECENT_ITEMS) return;

  const overflow = sorted.slice(MAX_RECENT_ITEMS);
  for (const oldLink of overflow) {
    const oldId = oldLink.imageId;
    await dbMod.remove(dbMod.ref(fbDb, `gallery/recent/${oldId}`));
    // Garbage-collect /image_blobs/{oldId} ONLY if neither starred in Favorites nor currently set as /images/current!
    if (!fav[oldId] && curId !== oldId) {
      await dbMod.remove(dbMod.ref(fbDb, `image_blobs/${oldId}`));
    }
  }
}

function renderLibraryLists() {
  const favEntries = Object.values(favoriteItemsMap).sort(
    (a, b) => (b.favoritedAt || 0) - (a.favoritedAt || 0)
  );
  const recEntries = Object.values(recentItemsMap).sort(
    (a, b) => (b.sentAt || b.createdAt || 0) - (a.sentAt || a.createdAt || 0)
  );

  renderLibrarySectionGrid(
    el.favoritesGrid,
    favEntries,
    "favorites",
    "No favorites starred yet. Click '☆ Favorite' on any frame in Recent History below to keep it permanently!"
  );

  renderLibrarySectionGrid(
    el.recentGrid,
    recEntries,
    "recent",
    "No frames sent yet. Switch to Dither Studio and click 'Send Selected to E-Ink'!"
  );
}

function renderLibrarySectionGrid(containerEl, linkItems, listType, emptyText) {
  if (!linkItems.length) {
    containerEl.innerHTML = `<p class="empty-note">${escapeHtml(emptyText)}</p>`;
    return;
  }

  containerEl.innerHTML = "";
  const previewMode = el.selPreviewMode.value;
  const isAdmin = currentUserRole === "admin";
  const currentPtrId = currentPointerObj?.imageId || "";

  for (const link of linkItems) {
    const id = link.imageId;
    const meta = imageMetaMap.get(id) || {};
    const isStarred = Boolean(favoriteItemsMap[id]);

    const displayLabel = meta.label || meta.algo || id;
    const kb = meta.compressedBytes ? `${Math.round(meta.compressedBytes / 1024)} KB` : "";
    const eventTime = listType === "favorites" ? link.favoritedAt : (link.sentAt || meta.createdAt);
    const eventWho = listType === "favorites" ? link.favoritedBy : (link.sentBy || meta.createdBy);
    const dateStr = eventTime ? new Date(eventTime).toLocaleString() : "";
    const whoShort = eventWho ? eventWho.split("@")[0] : "";
    const eventVerb = listType === "favorites" ? "starred" : "sent";

    const isActive = (activeFrameBaseId && activeFrameBaseId === id) || (!activeFrameBaseId && currentPtrId === id);

    const canRename = isAdmin || (meta.createdBy && meta.createdBy === currentUser?.email);
    const canRemoveFav = isAdmin || (favoriteItemsMap[id]?.favoritedBy === currentUser?.email);
    const canDeleteRecent = isAdmin || (link.sentBy === currentUser?.email) || (meta.createdBy === currentUser?.email);

    const card = document.createElement("div");
    card.className = "lib-card" + (isActive ? " active-on-frame" : "");
    card.innerHTML = `
      <div class="lib-thumb-box" title="Click to inspect 1:1 pixels">
        ${isActive ? `<span class="active-frame-pill">Active on Screen</span>` : ""}
        <span class="subtitle lib-loading-text">Unpacking 4bpp...</span>
      </div>
      <div class="lib-card-body">
        <div class="lib-meta-top">
          <div class="lib-title">
            <span>${escapeHtml(displayLabel)}</span>
            ${canRename ? `<button class="btn-link btn-rename-item" title="Rename image label">✎</button>` : ""}
          </div>
          ${kb ? `<span class="badge">${escapeHtml(kb)}</span>` : ""}
        </div>
        <div class="lib-submeta">
          ${escapeHtml(meta.algo || "spectra6")}${dateStr ? ` • ${eventVerb} ${escapeHtml(dateStr)}` : ""}${whoShort ? ` by ${escapeHtml(whoShort)}` : ""}
        </div>
        <div class="lib-actions">
          <button class="btn btn-primary btn-sm btn-display-now">Display on Frame</button>
          <button class="btn btn-sm btn-star ${isStarred ? "starred" : ""}">
            ${isStarred ? "★ Favorited" : "☆ Favorite"}
          </button>
          <button class="btn btn-ghost btn-sm btn-lib-inspect">1:1</button>
          ${
            listType === "recent" && canDeleteRecent
              ? `<button class="btn btn-danger-ghost btn-sm btn-delete-recent" title="Remove from Recent">Delete</button>`
              : ""
          }
        </div>
      </div>
    `;

    containerEl.appendChild(card);

    const thumbBox = card.querySelector(".lib-thumb-box");
    let loadedCanvas = null;

    getCachedOrRemoteBlob(id).then(async (blobObj) => {
      const loadingEl = thumbBox.querySelector(".lib-loading-text");
      if (!blobObj || !blobObj.zlibB64) {
        if (loadingEl) loadingEl.textContent = "Payload missing";
        return;
      }
      loadedCanvas = await unpackZlibBlobToCanvas(
        id,
        blobObj.zlibB64,
        meta.mount || blobObj.mount || "landscape_left",
        previewMode
      );
      if (loadingEl) loadingEl.remove();

      const c = document.createElement("canvas");
      c.width = loadedCanvas.width;
      c.height = loadedCanvas.height;
      c.getContext("2d").drawImage(loadedCanvas, 0, 0);
      thumbBox.appendChild(c);
    });

    const openLibModal = () => {
      if (!loadedCanvas) return;
      el.modalTitle.textContent = displayLabel;
      el.modalSubtitle.textContent = `${loadedCanvas.width}×${loadedCanvas.height} unpacked device frame${kb ? ` (${kb})` : ""}`;
      el.modalCanvas.width = loadedCanvas.width;
      el.modalCanvas.height = loadedCanvas.height;
      el.modalCanvas.getContext("2d").drawImage(loadedCanvas, 0, 0);
      el.modal.classList.remove("hidden");
    };

    thumbBox.addEventListener("click", openLibModal);
    card.querySelector(".btn-lib-inspect").addEventListener("click", openLibModal);

    // Display saved frame on EE02 via pure pointer update (0 KB blob re-upload!)
    card.querySelector(".btn-display-now").addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = "Setting...";
      try {
        await pushSavedLibraryItemToFrame(id, displayLabel);
      } finally {
        btn.disabled = false;
        btn.textContent = "Display on Frame";
      }
    });

    // Toggle Favorite link
    card.querySelector(".btn-star").addEventListener("click", async () => {
      if (isStarred) {
        if (!canRemoveFav) {
          showToast("Only Admin (or the user who starred this favorite) can remove it.");
          return;
        }
        await removeFavoriteItem(id);
      } else {
        await addFavoriteItem(id);
      }
    });

    // Rename single source of truth: /image_blobs/{id}/meta/label
    const renameBtn = card.querySelector(".btn-rename-item");
    if (renameBtn) {
      renameBtn.addEventListener("click", async () => {
        const next = prompt("Enter a label for this image:", meta.label || displayLabel);
        if (next === null) return;
        const { dbMod } = fbModules;
        try {
          await dbMod.set(dbMod.ref(fbDb, `image_blobs/${id}/meta/label`), next.trim());
          showToast("Updated image label!");
        } catch (err) {
          showToast(`Rename failed: ${err.message}`);
        }
      });
    }

    // Delete from Recent link list
    const delBtn = card.querySelector(".btn-delete-recent");
    if (delBtn) {
      delBtn.addEventListener("click", () => deleteRecentItem(id));
    }
  }
}

async function addFavoriteItem(imageId) {
  const { dbMod } = fbModules;
  try {
    await dbMod.set(dbMod.ref(fbDb, `gallery/favorites/${imageId}`), {
      imageId,
      favoritedAt: Date.now(),
      favoritedBy: currentUser.email
    });
    showToast("★ Added to Permanent Favorites!");
  } catch (err) {
    showToast(`Failed to favorite: ${err.message}`);
  }
}

async function removeFavoriteItem(imageId) {
  const { dbMod } = fbModules;
  try {
    await dbMod.remove(dbMod.ref(fbDb, `gallery/favorites/${imageId}`));
    const curId = currentPointerObj?.imageId || "";
    // Garbage-collect /image_blobs/{imageId} ONLY if not in Recent AND not currently set as /images/current!
    if (!recentItemsMap[imageId] && curId !== imageId) {
      await dbMod.remove(dbMod.ref(fbDb, `image_blobs/${imageId}`));
    }
    showToast("Removed from Favorites.");
  } catch (err) {
    showToast(`Failed to remove favorite: ${err.message}`);
  }
}

async function deleteRecentItem(imageId) {
  const { dbMod } = fbModules;
  try {
    await dbMod.remove(dbMod.ref(fbDb, `gallery/recent/${imageId}`));
    const curId = currentPointerObj?.imageId || "";
    // Garbage-collect /image_blobs/{imageId} ONLY if neither starred in Favorites nor set as /images/current!
    if (!favoriteItemsMap[imageId] && curId !== imageId) {
      await dbMod.remove(dbMod.ref(fbDb, `image_blobs/${imageId}`));
    }
    showToast("Deleted from Recent History.");
  } catch (err) {
    showToast(`Delete failed: ${err.message}`);
  }
}

// Set an existing /image_blobs/{imageId} as current using pure ~100-byte link updates (zero blob duplication!)
async function pushSavedLibraryItemToFrame(imageId, displayLabel = "") {
  const { dbMod } = fbModules;
  try {
    const now = Date.now();
    // Unique trigger ID `${imageId}__r${now}` forces ESP32 refresh even if re-displaying the same image after clearing white
    const triggerImageId = `${imageId}__r${now}`;

    await Promise.all([
      dbMod.set(dbMod.ref(fbDb, "images/current"), {
        imageId,
        setAt: now,
        setBy: currentUser.email
      }),
      dbMod.set(dbMod.ref(fbDb, `gallery/recent/${imageId}`), {
        imageId,
        sentAt: now,
        sentBy: currentUser.email
      })
    ]);

    const controlPatch =
      currentUserRole === "admin"
        ? {
            imageId: triggerImageId,
            command: "none",
            updatedAt: now,
            updatedBy: currentUser.email
          }
        : {
            imageId: triggerImageId,
            updatedAt: now,
            updatedBy: currentUser.email
          };

    await dbMod.update(dbMod.ref(fbDb, `devices/${DEVICE_ID}/control`), controlPatch);
    pruneOldRecentItems().catch(() => {});
    showToast(`Set '${displayLabel || imageId}' as active frame!`);
  } catch (err) {
    showToast(`Failed to set current frame: ${err.message}`);
  }
}

// Upload new dithered image ONCE to /image_blobs/{imageId}, then write lightweight links to current, recent, and control!
el.btnSendFrame.addEventListener("click", async () => {
  if (!currentUser || !fbDb || (currentUserRole !== "admin" && currentUserRole !== "guest")) return;
  const origLabel = el.btnSendFrame.textContent;
  el.btnSendFrame.disabled = true;

  try {
    el.btnSendFrame.textContent = "Packing 4bpp...";
    const mount = el.selMount.value;
    const rawPacked = await requestPackedFrame(selectedAlgoId, mount); // 960,000 bytes

    el.btnSendFrame.textContent = "Compressing...";
    const compressed = await zlibCompressBytes(rawPacked);
    const b64Payload = uint8ToBase64(compressed);
    const imageId = `img_${Date.now()}`;
    const now = Date.now();

    el.btnSendFrame.textContent = `Uploading (${Math.round(compressed.length / 1024)} KB)...`;
    const { dbMod } = fbModules;

    // 1. Write full image record ONCE to /image_blobs/{imageId}
    await dbMod.set(dbMod.ref(fbDb, `image_blobs/${imageId}`), {
      meta: {
        imageId,
        label: "",
        algo: selectedAlgoId,
        mount,
        rawBytes: rawPacked.length,
        compressedBytes: compressed.length,
        createdAt: now,
        createdBy: currentUser.email
      },
      zlibB64: b64Payload
    });

    await saveBlobToLocalCache(imageId, { zlibB64: b64Payload, mount, algo: selectedAlgoId });

    // 2. Write lightweight relational links to /images/current and /gallery/recent/{imageId}
    await Promise.all([
      dbMod.set(dbMod.ref(fbDb, "images/current"), {
        imageId,
        setAt: now,
        setBy: currentUser.email
      }),
      dbMod.set(dbMod.ref(fbDb, `gallery/recent/${imageId}`), {
        imageId,
        sentAt: now,
        sentBy: currentUser.email
      })
    ]);

    // 3. Trigger EE02 SSE listener
    const controlPatch =
      currentUserRole === "admin"
        ? {
            imageId,
            command: "none",
            config: getDeviceConfigObject(),
            updatedAt: now,
            updatedBy: currentUser.email
          }
        : {
            imageId,
            updatedAt: now,
            updatedBy: currentUser.email
          };

    await dbMod.update(dbMod.ref(fbDb, `devices/${DEVICE_ID}/control`), controlPatch);

    // 4. Auto-prune Recent History beyond 10 (preserving Favorited & Current blobs)
    pruneOldRecentItems().catch((e) => console.warn("Prune warning:", e));

    const ratioPct = Math.round((compressed.length / rawPacked.length) * 100);
    showToast(
      `Sent ${selectedAlgoId} to EE02! (${Math.round(compressed.length / 1024)} KB stored once in image_blobs, ${ratioPct}%)`
    );
  } catch (err) {
    console.error(err);
    showToast(`Upload failed: ${err.message}`, 5000);
  } finally {
    el.btnSendFrame.disabled = !(currentUserRole === "admin" || currentUserRole === "guest");
    el.btnSendFrame.textContent = origLabel;
  }
});

el.btnSaveConfig.addEventListener("click", async () => {
  if (!currentUser || !fbDb) return;
  try {
    const { dbMod } = fbModules;
    await dbMod.update(dbMod.ref(fbDb, `devices/${DEVICE_ID}/control`), {
      config: getDeviceConfigObject(),
      updatedAt: Date.now()
    });
    showToast("Device settings saved to Firebase!");
  } catch (err) {
    showToast(`Failed to save config: ${err.message}`);
  }
});

async function sendRemoteCommand(cmdName) {
  if (!currentUser || !fbDb) return;
  try {
    const { dbMod } = fbModules;
    await dbMod.update(dbMod.ref(fbDb, `devices/${DEVICE_ID}/control`), {
      command: cmdName,
      commandNonce: Date.now(),
      config: getDeviceConfigObject()
    });
    showToast(`Sent '${cmdName}' command to EE02!`);
  } catch (err) {
    showToast(`Command failed: ${err.message}`);
  }
}

el.btnRemoteWhite.addEventListener("click", () => sendRemoteCommand("clear_white"));
el.btnRemoteTest.addEventListener("click", () => sendRemoteCommand("test_pattern"));

// -------------------- Wireless HTTPS Pull OTA Management (Admin Only) --------------------
let hostedOtaManifest = null;

async function fetchHostedOtaManifest() {
  try {
    const resp = await fetch(`./ota/manifest.json?t=${Date.now()}`, { cache: "no-store" });
    if (!resp.ok) {
      hostedOtaManifest = null;
      updateOtaPanelUi();
      return;
    }
    const data = await resp.json();
    if (data && data.version && data.url) {
      hostedOtaManifest = data;
    }
  } catch (_) {
    hostedOtaManifest = null;
  }
  updateOtaPanelUi();
}

function updateOtaPanelUi() {
  if (!el.lblDeviceFw) return;
  const devVer = latestTelemetry?.fwVersion || null;
  el.lblDeviceFw.textContent = devVer ? `v${devVer}` : (latestTelemetry ? "pre-OTA (USB flash once)" : "--");

  if (!hostedOtaManifest) {
    el.lblHostedFw.textContent = "none";
    el.btnTriggerOta.disabled = true;
    el.btnTriggerOta.className = "btn btn-ghost btn-sm";
    el.btnTriggerOta.textContent = "Run deploy-ota.ps1 to stage OTA";
    return;
  }

  const kb = hostedOtaManifest.size ? ` (${Math.round(hostedOtaManifest.size / 1024)} KB)` : "";
  el.lblHostedFw.textContent = `v${hostedOtaManifest.version}${kb}`;

  const isAdmin = currentUserRole === "admin";
  el.btnTriggerOta.disabled = !isAdmin;

  const isNewerOrDifferent = !devVer || devVer !== hostedOtaManifest.version;
  if (isNewerOrDifferent) {
    el.btnTriggerOta.className = "btn btn-primary btn-sm";
    el.btnTriggerOta.textContent = `Push OTA Update -> v${hostedOtaManifest.version}`;
  } else {
    el.btnTriggerOta.className = "btn btn-ghost btn-sm";
    el.btnTriggerOta.textContent = `Up to Date (Re-flash v${hostedOtaManifest.version})`;
  }
}

el.btnTriggerOta.addEventListener("click", async () => {
  if (!currentUser || !fbDb || currentUserRole !== "admin" || !hostedOtaManifest) return;

  const devVer = latestTelemetry?.fwVersion || null;
  const isSameVersion = devVer === hostedOtaManifest.version;
  if (isSameVersion) {
    const ok = confirm(`EE02 is already running v${devVer}. Force re-flash v${hostedOtaManifest.version} anyway?`);
    if (!ok) return;
  }

  try {
    const fullBinUrl = new URL(hostedOtaManifest.url, window.location.origin).href;
    const { dbMod } = fbModules;
    await dbMod.update(dbMod.ref(fbDb, `devices/${DEVICE_ID}/control`), {
      ota: {
        version: hostedOtaManifest.version,
        url: fullBinUrl,
        md5: hostedOtaManifest.md5 || "",
        size: hostedOtaManifest.size || 0,
        force: isSameVersion,
        nonce: Date.now()
      },
      updatedAt: Date.now(),
      updatedBy: currentUser.email
    });

    const isSleeping = (latestTelemetry?.mode || el.selSyncMode.value) === "deep_sleep";
    showToast(
      isSleeping
        ? `Queued OTA v${hostedOtaManifest.version}! EE02 will flash automatically on its next wake-up (or press KEY1).`
        : `Triggered OTA v${hostedOtaManifest.version}! Watch the top status bar (~6-10s to flash & reboot).`,
      5500
    );
  } catch (err) {
    showToast(`Failed to trigger OTA: ${err.message}`);
  }
});

// -------------------- Boot Studio --------------------
sourceImage = buildSampleSceneCanvas();
runDitherNow();
initFirebaseIfConfigured();
fetchHostedOtaManifest();
