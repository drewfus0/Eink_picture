// Web Worker: Spectra 6 Pre-processing, Multi-Algorithm Dithering, and Native 4bpp Packing

// Hardware 4-bit color codes expected by Seeed_GFX EPaper _img8 buffer (BOARD_SCREEN_COMBO 510)
// 0: Black (0xF), 1: White (0x0), 2: Red (0x6), 3: Yellow (0xB), 4: Green (0x2), 5: Blue (0xD)
const TFT_NIBBLE_CODES = new Uint8Array([0x0F, 0x00, 0x06, 0x0B, 0x02, 0x0D]);

// Measured physical Spectra 6 reflectance sRGB swatches (matte paper ink)
const CALIBRATED_SWATCHES = [
  [25, 30, 33],     // Black
  [232, 232, 226],  // Paper White
  [178, 19, 24],    // Red
  [239, 222, 68],   // Yellow
  [18, 95, 32],     // Green
  [33, 87, 186]     // Blue
];

// Raw uncalibrated digital sRGB primaries (for comparison & vivid preview mode)
const DIGITAL_SWATCHES = [
  [0, 0, 0],        // Black
  [255, 255, 255],  // White
  [225, 20, 20],    // Red
  [255, 235, 0],    // Yellow
  [0, 180, 40],     // Green
  [0, 85, 235]      // Blue
];

const PURE_RGB_MATCH = [
  [0, 0, 0],
  [255, 255, 255],
  [255, 0, 0],
  [255, 255, 0],
  [0, 255, 0],
  [0, 0, 255]
];

const BAYER_4X4 = [
   0,  8,  2, 10,
  12,  4, 14,  6,
   3, 11,  1,  9,
  15,  7, 13,  5
];

const BAYER_8X8 = [
   0, 32,  8, 40,  2, 34, 10, 42,
  48, 16, 56, 24, 50, 18, 58, 26,
  12, 44,  4, 36, 14, 46,  6, 38,
  60, 28, 52, 20, 62, 30, 54, 22,
   3, 35, 11, 43,  1, 33,  9, 41,
  51, 19, 59, 27, 49, 17, 57, 25,
  15, 47,  7, 39, 13, 45,  5, 37,
  63, 31, 55, 23, 61, 29, 53, 21
];

// Fast sRGB (0..255) -> Oklab [L, a, b]
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function rgbToOklab(r, g, b) {
  const lr = SRGB_TO_LINEAR[r];
  const lg = SRGB_TO_LINEAR[g];
  const lb = SRGB_TO_LINEAR[b];

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
  ];
}

// 32x32x32 3D LUT cache for ultra-fast nearest-color and pair-mixing lookups
let cachedLutKey = "";
let nearestLut = null;      // Uint8Array(32768) -> palette index 0..5
let pairMixLutA = null;     // Uint8Array(32768) -> color A (0..5)
let pairMixLutB = null;     // Uint8Array(32768) -> color B (0..5)
let pairMixLutRatio = null; // Uint8Array(32768) -> ratio 0..4 (0%, 25%, 50%, 75%, 100% of B)

function ensureColorLuts(paletteMode, distanceMode) {
  const key = `${paletteMode}:${distanceMode}`;
  if (key === cachedLutKey && nearestLut) return;
  cachedLutKey = key;

  const pal = paletteMode === "calibrated" ? CALIBRATED_SWATCHES : PURE_RGB_MATCH;
  const palLab = pal.map(([r, g, b]) => rgbToOklab(r, g, b));

  // Build candidate 2-color mix states (6 solids + 15 pairs x 3 intermediate steps = 51 virtual tones)
  const mixStates = [];
  for (let i = 0; i < 6; i++) {
    mixStates.push({ a: i, b: i, ratio: 0, rgb: pal[i], lab: palLab[i], penalty: 0 });
  }
  for (let a = 0; a < 6; a++) {
    for (let b = a + 1; b < 6; b++) {
      // Penalize extremely high-contrast opposite pairs (e.g. Black+White harshness vs smoother pairs) slightly
      const contrast = Math.hypot(
        palLab[a][0] - palLab[b][0],
        palLab[a][1] - palLab[b][1],
        palLab[a][2] - palLab[b][2]
      );
      const basePenalty = contrast * 0.035;

      for (let step = 1; step <= 3; step++) {
        const t = step * 0.25;
        // Mix in linear light for accurate reflective optical blending!
        const lr = (1 - t) * SRGB_TO_LINEAR[pal[a][0]] + t * SRGB_TO_LINEAR[pal[b][0]];
        const lg = (1 - t) * SRGB_TO_LINEAR[pal[a][1]] + t * SRGB_TO_LINEAR[pal[b][1]];
        const lb = (1 - t) * SRGB_TO_LINEAR[pal[a][2]] + t * SRGB_TO_LINEAR[pal[b][2]];

        const toSrgb = (v) => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
        const mr = Math.max(0, Math.min(255, toSrgb(lr)));
        const mg = Math.max(0, Math.min(255, toSrgb(lg)));
        const mb = Math.max(0, Math.min(255, toSrgb(lb)));

        mixStates.push({
          a,
          b,
          ratio: step, // 1=25%, 2=50% checkerboard, 3=75%
          rgb: [mr, mg, mb],
          lab: rgbToOklab(mr, mg, mb),
          penalty: basePenalty
        });
      }
    }
  }

  nearestLut = new Uint8Array(32768);
  pairMixLutA = new Uint8Array(32768);
  pairMixLutB = new Uint8Array(32768);
  pairMixLutRatio = new Uint8Array(32768);

  const distFn = (r, g, b, lab, targetRgb, targetLab) => {
    if (distanceMode === "oklab") {
      const dL = lab[0] - targetLab[0];
      const da = lab[1] - targetLab[1];
      const db = lab[2] - targetLab[2];
      return dL * dL + da * da + db * db;
    } else if (distanceMode === "redmean") {
      const rmean = (r + targetRgb[0]) * 0.5;
      const dr = r - targetRgb[0];
      const dg = g - targetRgb[1];
      const db = b - targetRgb[2];
      return (2 + rmean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rmean) / 256) * db * db;
    } else {
      const dr = r - targetRgb[0];
      const dg = g - targetRgb[1];
      const db = b - targetRgb[2];
      return dr * dr + dg * dg + db * db;
    }
  };

  let idx = 0;
  for (let ri = 0; ri < 32; ri++) {
    const r = (ri << 3) | (ri >> 2);
    for (let gi = 0; gi < 32; gi++) {
      const g = (gi << 3) | (gi >> 2);
      for (let bi = 0; bi < 32; bi++) {
        const b = (bi << 3) | (bi >> 2);
        const lab = distanceMode === "oklab" ? rgbToOklab(r, g, b) : null;

        // 1. Single closest color
        let bestI = 0;
        let bestD = Infinity;
        for (let p = 0; p < 6; p++) {
          const d = distFn(r, g, b, lab, pal[p], palLab[p]);
          if (d < bestD) {
            bestD = d;
            bestI = p;
          }
        }
        nearestLut[idx] = bestI;

        // 2. Best 2-pigment optical pair mix
        let bestMix = mixStates[0];
        let bestMixD = Infinity;
        for (let m = 0; m < mixStates.length; m++) {
          const st = mixStates[m];
          let d = distFn(r, g, b, lab, st.rgb, st.lab);
          if (distanceMode === "oklab") {
            d += st.penalty * st.penalty;
          } else {
            d += st.penalty * 4000;
          }
          if (d < bestMixD) {
            bestMixD = d;
            bestMix = st;
          }
        }
        pairMixLutA[idx] = bestMix.a;
        pairMixLutB[idx] = bestMix.b;
        pairMixLutRatio[idx] = bestMix.ratio;
        idx++;
      }
    }
  }
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

// Pre-process RGBA image buffer (Brightness, Contrast, Saturation, Gamma, Warmth, Sharpen)
function preprocessImage(srcRgba, w, h, params) {
  const {
    brightness = 0,    // -50..50
    contrast = 5,      // -50..50
    saturation = 128,  // 0..250 (%)
    gamma = 1.0,       // 0.5..2.0
    warmth = 0,        // -40..40
    sharpen = 15       // 0..100 (%)
  } = params;

  const out = new Uint8ClampedArray(w * h * 3);
  const cFactor = (259 * (contrast * 2.55 + 255)) / (255 * (259 - contrast * 2.55));
  const sat = saturation / 100;
  const bShift = brightness * 2.2;
  const invGamma = 1 / Math.max(0.2, gamma);

  const gammaLut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    gammaLut[i] = clampByte(Math.round(255 * Math.pow(i / 255, invGamma)));
  }

  for (let i = 0, j = 0; i < srcRgba.length; i += 4, j += 3) {
    const a = srcRgba[i + 3] / 255;
    // Composite transparent pixels onto warm paper white
    let r = srcRgba[i] * a + 240 * (1 - a);
    let g = srcRgba[i + 1] * a + 240 * (1 - a);
    let b = srcRgba[i + 2] * a + 236 * (1 - a);

    // Brightness + Warmth
    r += bShift + warmth * 0.9;
    g += bShift;
    b += bShift - warmth * 0.9;

    // Contrast
    r = cFactor * (r - 128) + 128;
    g = cFactor * (g - 128) + 128;
    b = cFactor * (b - 128) + 128;

    // Saturation (Rec.709 luma)
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = luma + (r - luma) * sat;
    g = luma + (g - luma) * sat;
    b = luma + (b - luma) * sat;

    out[j] = gammaLut[clampByte(Math.round(r))];
    out[j + 1] = gammaLut[clampByte(Math.round(g))];
    out[j + 2] = gammaLut[clampByte(Math.round(b))];
  }

  if (sharpen <= 0) return out;

  // Lightweight 3x3 unsharp mask for crisp edges before dithering
  const amount = (sharpen / 100) * 0.85;
  const sharpened = new Uint8ClampedArray(out.length);
  sharpened.set(out);
  const stride = w * 3;

  for (let y = 1; y < h - 1; y++) {
    let rowOff = y * stride + 3;
    for (let x = 1; x < w - 1; x++, rowOff += 3) {
      for (let c = 0; c < 3; c++) {
        const center = out[rowOff + c];
        const neighbors = (
          out[rowOff - stride + c] +
          out[rowOff + stride + c] +
          out[rowOff - 3 + c] +
          out[rowOff + 3 + c]
        ) * 0.25;
        sharpened[rowOff + c] = clampByte(Math.round(center + (center - neighbors) * amount));
      }
    }
  }
  return sharpened;
}

// Generic Error Diffusion runner (supports 2-row and 3-row kernels + serpentine scanning)
function runErrorDiffusion(rgbBuf, w, h, pal, kernelType, strength) {
  const indices = new Uint8Array(w * h);
  const pad = 2;
  const rowLen = (w + pad * 2) * 3;
  let err0 = new Float32Array(rowLen);
  let err1 = new Float32Array(rowLen);
  let err2 = new Float32Array(rowLen);

  for (let y = 0; y < h; y++) {
    err1.fill(0); // Wait: err1 holds row+1 from previous step, so shift first below!
    // Actually shift at end of row! Let's not zero err1 here.
    break;
  }
  err0.fill(0);
  err1.fill(0);
  err2.fill(0);

  for (let y = 0; y < h; y++) {
    const serpentine = (y & 1) === 1;
    const xStart = serpentine ? w - 1 : 0;
    const xEnd = serpentine ? -1 : w;
    const dir = serpentine ? -1 : 1;

    for (let x = xStart; x !== xEnd; x += dir) {
      const pOff = (y * w + x) * 3;
      const eOff = (x + pad) * 3;

      const r = clampByte(Math.round(rgbBuf[pOff] + err0[eOff]));
      const g = clampByte(Math.round(rgbBuf[pOff + 1] + err0[eOff + 1]));
      const b = clampByte(Math.round(rgbBuf[pOff + 2] + err0[eOff + 2]));

      const lutIdx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const cIdx = nearestLut[lutIdx];
      indices[y * w + x] = cIdx;

      const er = (r - pal[cIdx][0]) * strength;
      const eg = (g - pal[cIdx][1]) * strength;
      const eb = (b - pal[cIdx][2]) * strength;

      const d1 = dir * 3;
      const d2 = dir * 6;

      if (kernelType === "floyd_steinberg") {
        // 7/16, 3/16, 5/16, 1/16
        err0[eOff + d1]     += er * 0.4375; err0[eOff + d1 + 1] += eg * 0.4375; err0[eOff + d1 + 2] += eb * 0.4375;
        err1[eOff - d1]     += er * 0.1875; err1[eOff - d1 + 1] += eg * 0.1875; err1[eOff - d1 + 2] += eb * 0.1875;
        err1[eOff]          += er * 0.3125; err1[eOff + 1]      += eg * 0.3125; err1[eOff + 2]      += eb * 0.3125;
        err1[eOff + d1]     += er * 0.0625; err1[eOff + d1 + 1] += eg * 0.0625; err1[eOff + d1 + 2] += eb * 0.0625;
      } else if (kernelType === "atkinson") {
        // 1/8 to 6 neighbors (total 6/8 = 0.75)
        const w8 = 0.125;
        err0[eOff + d1]     += er * w8; err0[eOff + d1 + 1] += eg * w8; err0[eOff + d1 + 2] += eb * w8;
        err0[eOff + d2]     += er * w8; err0[eOff + d2 + 1] += eg * w8; err0[eOff + d2 + 2] += eb * w8;
        err1[eOff - d1]     += er * w8; err1[eOff - d1 + 1] += eg * w8; err1[eOff - d1 + 2] += eb * w8;
        err1[eOff]          += er * w8; err1[eOff + 1]      += eg * w8; err1[eOff + 2]      += eb * w8;
        err1[eOff + d1]     += er * w8; err1[eOff + d1 + 1] += eg * w8; err1[eOff + d1 + 2] += eb * w8;
        err2[eOff]          += er * w8; err2[eOff + 1]      += eg * w8; err2[eOff + 2]      += eb * w8;
      } else if (kernelType === "stucki") {
        // [8, 4 / 2, 4, 8, 4, 2 / 1, 2, 4, 2, 1] / 42
        const k1 = 1 / 42, k2 = 2 / 42, k4 = 4 / 42, k8 = 8 / 42;
        err0[eOff + d1] += er * k8; err0[eOff + d1 + 1] += eg * k8; err0[eOff + d1 + 2] += eb * k8;
        err0[eOff + d2] += er * k4; err0[eOff + d2 + 1] += eg * k4; err0[eOff + d2 + 2] += eb * k4;

        err1[eOff - d2] += er * k2; err1[eOff - d2 + 1] += eg * k2; err1[eOff - d2 + 2] += eb * k2;
        err1[eOff - d1] += er * k4; err1[eOff - d1 + 1] += eg * k4; err1[eOff - d1 + 2] += eb * k4;
        err1[eOff]      += er * k8; err1[eOff + 1]      += eg * k8; err1[eOff + 2]      += eb * k8;
        err1[eOff + d1] += er * k4; err1[eOff + d1 + 1] += eg * k4; err1[eOff + d1 + 2] += eb * k4;
        err1[eOff + d2] += er * k2; err1[eOff + d2 + 1] += eg * k2; err1[eOff + d2 + 2] += eb * k2;

        err2[eOff - d2] += er * k1; err2[eOff - d2 + 1] += eg * k1; err2[eOff - d2 + 2] += eb * k1;
        err2[eOff - d1] += er * k2; err2[eOff - d1 + 1] += eg * k2; err2[eOff - d1 + 2] += eb * k2;
        err2[eOff]      += er * k4; err2[eOff + 1]      += eg * k4; err2[eOff + 2]      += eb * k4;
        err2[eOff + d1] += er * k2; err2[eOff + d1 + 1] += eg * k2; err2[eOff + d1 + 2] += eb * k2;
        err2[eOff + d2] += er * k1; err2[eOff + d2 + 1] += eg * k1; err2[eOff + d2 + 2] += eb * k1;
      } else if (kernelType === "sierra_lite") {
        // [2 / 1, 1] / 4
        err0[eOff + d1] += er * 0.50; err0[eOff + d1 + 1] += eg * 0.50; err0[eOff + d1 + 2] += eb * 0.50;
        err1[eOff - d1] += er * 0.25; err1[eOff - d1 + 1] += eg * 0.25; err1[eOff - d1 + 2] += eb * 0.25;
        err1[eOff]      += er * 0.25; err1[eOff + 1]      += eg * 0.25; err1[eOff + 2]      += eb * 0.25;
      }
    }

    const tmp = err0;
    err0 = err1;
    err1 = err2;
    err2 = tmp;
    err2.fill(0);
  }

  return indices;
}

function runBayer8x8(rgbBuf, w, h, spread) {
  const indices = new Uint8Array(w * h);
  const scale = spread * 68;
  for (let y = 0; y < h; y++) {
    const mRow = (y & 7) << 3;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const pOff = (rowOff + x) * 3;
      const t = (BAYER_8X8[mRow + (x & 7)] / 63.0 - 0.5) * scale;
      const r = clampByte(Math.round(rgbBuf[pOff] + t));
      const g = clampByte(Math.round(rgbBuf[pOff + 1] + t));
      const b = clampByte(Math.round(rgbBuf[pOff + 2] + t));
      const lutIdx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      indices[rowOff + x] = nearestLut[lutIdx];
    }
  }
  return indices;
}

// MyEmbeddedStuff 50% Checkerboard + epd-dither Optical Pair Mixing (no error bleed / zero worms)
function runOpticalPairDither(rgbBuf, w, h, useBlueNoise = false) {
  const indices = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const pOff = (rowOff + x) * 3;
      const r = rgbBuf[pOff];
      const g = rgbBuf[pOff + 1];
      const b = rgbBuf[pOff + 2];
      const lutIdx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

      const colA = pairMixLutA[lutIdx];
      const colB = pairMixLutB[lutIdx];
      const ratio = pairMixLutRatio[lutIdx]; // 0, 1 (25%), 2 (50%), 3 (75%)

      if (ratio === 0 || colA === colB) {
        indices[rowOff + x] = colA;
      } else if (useBlueNoise) {
        // Interleaved Gradient Noise (Jimenez) for organic stipple without grid lines
        const ign = (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1;
        indices[rowOff + x] = ign < ratio * 0.25 ? colB : colA;
      } else if (ratio === 2) {
        // Exact 50% crisp checkerboard (MyEmbeddedStuff 13+ tone pattern)
        indices[rowOff + x] = ((x + y) & 1) ? colB : colA;
      } else {
        // 25% or 75% clean 4x4 Bayer sub-pattern
        const threshold4 = BAYER_4X4[((y & 3) << 2) + (x & 3)]; // 0..15
        indices[rowOff + x] = threshold4 < ratio * 4 ? colB : colA;
      }
    }
  }
  return indices;
}

function indicesToRgba(indices, w, h, previewMode) {
  const swatches = previewMode === "paper" ? CALIBRATED_SWATCHES : DIGITAL_SWATCHES;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, j = 0; i < indices.length; i++, j += 4) {
    const c = swatches[indices[i]];
    rgba[j] = c[0];
    rgba[j + 1] = c[1];
    rgba[j + 2] = c[2];
    rgba[j + 3] = 255;
  }
  return rgba;
}

// Pack dithered palette indices (0..5) into Seeed_GFX native 1200x1600 4bpp buffer (960,000 bytes)
// Verified directly against physical 13.3" EL133UF1 / T133A01 glass orientation!
function packSeeedGfx4Bpp(indices, srcW, srcH, mount) {
  const NATIVE_W = 1200;
  const NATIVE_H = 1600;
  const packed = new Uint8Array((NATIVE_W * NATIVE_H) / 2); // 960,000 bytes
  // Default fill with TFT_WHITE (0x00 -> both nibbles 0x0)
  packed.fill(0x00);

  const isLandscapeMount = mount === "landscape_left" || mount === "landscape_right";
  const targetW = isLandscapeMount ? 1600 : 1200;
  const targetH = isLandscapeMount ? 1200 : 1600;

  // Center image if source orientation differs from mount orientation
  const offX = Math.floor((targetW - srcW) / 2);
  const offY = Math.floor((targetH - srcH) / 2);

  for (let sy = 0; sy < srcH; sy++) {
    const dy = sy + offY;
    if (dy < 0 || dy >= targetH) continue;

    for (let sx = 0; sx < srcW; sx++) {
      const dx = sx + offX;
      if (dx < 0 || dx >= targetW) continue;

      const nibble = TFT_NIBBLE_CODES[indices[sy * srcW + sx]];

      let bx, by;
      if (mount === "landscape_left") {
        // FPC ribbon on Left (matches standard bench/box orientation)
        bx = dy;
        by = 1599 - dx;
      } else if (mount === "landscape_right") {
        // FPC ribbon on Right
        bx = 1199 - dy;
        by = dx;
      } else if (mount === "portrait_bottom") {
        // FPC ribbon at Bottom
        bx = 1199 - dx;
        by = 1599 - dy;
      } else {
        // portrait_top: Raw (0,0) native buffer order
        bx = dx;
        by = dy;
      }

      const byteIdx = (by * NATIVE_W + bx) >> 1;
      if ((bx & 1) === 0) {
        packed[byteIdx] = (nibble << 4) | (packed[byteIdx] & 0x0F);
      } else {
        packed[byteIdx] = (packed[byteIdx] & 0xF0) | nibble;
      }
    }
  }

  return packed;
}

const ALGORITHMS = [
  { id: "floyd_steinberg", name: "Floyd–Steinberg", subtitle: "Classic smooth photo error diffusion" },
  { id: "atkinson", name: "Atkinson", subtitle: "Crisp highlights & high e-paper contrast" },
  { id: "stucki", name: "Stucki", subtitle: "Wide 3-row kernel, minimal worms" },
  { id: "bayer_8x8", name: "Bayer 8×8 Ordered", subtitle: "Crosshatch grid, sharp UI & posters" },
  { id: "checker_pair", name: "Checkerboard Pair Mix", subtitle: "MyEmbeddedStuff 50% / Bayer 2-color mix" },
  { id: "ign_pair", name: "Blue-Noise Pair Mix", subtitle: "epd-dither style organic 2-color stipple" }
];

let lastResults = {};
let lastDims = { w: 1600, h: 1200 };

self.onmessage = (e) => {
  const msg = e.data;

  if (msg.type === "PROCESS_ALL") {
    const t0 = performance.now();
    const { jobId, rgbaBuffer, width, height, settings } = msg;
    const srcRgba = new Uint8ClampedArray(rgbaBuffer);

    ensureColorLuts(settings.paletteMode, settings.distanceMode);
    const pal = settings.paletteMode === "calibrated" ? CALIBRATED_SWATCHES : PURE_RGB_MATCH;
    const strength = (settings.ditherStrength ?? 90) / 100;

    const rgbBuf = preprocessImage(srcRgba, width, height, settings);

    lastDims = { w: width, h: height };
    lastResults = {};

    const outputs = [];
    const transferList = [];

    for (const algo of ALGORITHMS) {
      let idxBuf;
      if (algo.id === "floyd_steinberg" || algo.id === "atkinson" || algo.id === "stucki") {
        idxBuf = runErrorDiffusion(rgbBuf, width, height, pal, algo.id, strength);
      } else if (algo.id === "bayer_8x8") {
        idxBuf = runBayer8x8(rgbBuf, width, height, strength);
      } else if (algo.id === "checker_pair") {
        idxBuf = runOpticalPairDither(rgbBuf, width, height, false);
      } else {
        idxBuf = runOpticalPairDither(rgbBuf, width, height, true);
      }

      lastResults[algo.id] = idxBuf;

      // Compute pigment usage breakdown for fun insight
      const counts = [0, 0, 0, 0, 0, 0];
      for (let i = 0; i < idxBuf.length; i++) counts[idxBuf[i]]++;

      const previewRgba = indicesToRgba(idxBuf, width, height, settings.previewMode);
      outputs.push({
        id: algo.id,
        name: algo.name,
        subtitle: algo.subtitle,
        rgbaBuffer: previewRgba.buffer,
        counts
      });
      transferList.push(previewRgba.buffer);
    }

    const elapsedMs = Math.round(performance.now() - t0);
    self.postMessage({ type: "PROCESS_DONE", jobId, width, height, elapsedMs, outputs }, transferList);
  } else if (msg.type === "RECOLOR_PREVIEW") {
    const { previewMode } = msg;
    const outputs = [];
    const transferList = [];
    for (const algo of ALGORITHMS) {
      const idxBuf = lastResults[algo.id];
      if (!idxBuf) continue;
      const previewRgba = indicesToRgba(idxBuf, lastDims.w, lastDims.h, previewMode);
      outputs.push({ id: algo.id, rgbaBuffer: previewRgba.buffer });
      transferList.push(previewRgba.buffer);
    }
    self.postMessage({ type: "RECOLOR_DONE", width: lastDims.w, height: lastDims.h, outputs }, transferList);
  } else if (msg.type === "PACK_FRAME") {
    const { algoId, mount } = msg;
    const idxBuf = lastResults[algoId];
    if (!idxBuf) {
      self.postMessage({ type: "PACK_ERROR", error: "No dithered image ready yet." });
      return;
    }
    const packed = packSeeedGfx4Bpp(idxBuf, lastDims.w, lastDims.h, mount);
    self.postMessage(
      { type: "PACK_DONE", algoId, mount, packedBuffer: packed.buffer },
      [packed.buffer]
    );
  }
};
