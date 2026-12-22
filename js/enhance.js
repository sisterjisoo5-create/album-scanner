/**
 * enhance.js — 낡은 사진 보정 + 카메라·필름 룩.
 *
 *   ① 빛 반사(글레어) 완화  — 앨범 비닐·실내등 때문에 하얗게 뜬 영역을 주변 색/밝기로 눌러 준다
 *   ② 누런 색 제거(자동 화이트밸런스) ③ 저대비 늘리기(히스토그램 스트레칭) ④ 채도 살짝
 *   ⑤ 시대별 카메라·필름 룩 6종 (원본 / 70~80s 흑백 인화 / 80s Kodak Gold 200 /
 *      90s Panasonic C-Print / 00s CCD R / 현재 Canon R5 II)
 *
 * 전부 순수 픽셀 연산입니다. 생성형 보정이나 흐림(스무딩)으로 디테일을 뭉개는 처리는 쓰지 않습니다.
 * 원본은 건드리지 않고 새 캔버스를 돌려줍니다.
 */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a, b, v) => {
  if (v <= a) return 0;
  if (v >= b) return 1;
  const t = (v - a) / (b - a);
  return t * t * (3 - 2 * t);
};
const smoothstep01 = (t) => t * t * (3 - 2 * t);
/** 232 이상은 완만하게 압축 (하이라이트 클리핑 방지) */
const knee = (v) => (v <= 236 ? v : 236 + (v - 236) * 0.4);

function copyCanvas(src) {
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  out.getContext('2d').drawImage(src, 0, 0);
  return out;
}

function percentileOf(hist, total, p) {
  const target = total * p;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

/* ══════════════════════════════════════════════════════════════
   ① 빛 반사(글레어) 완화
   ─ 하얗게 뜬(고휘도·저채도) 픽셀을 찾아, 그 주변의 실제 색·밝기로
     '부드러운 밝기 그라데이션만큼' 끌어내린다.
   ─ 밝기 이동량이 천천히 변하는 필드라서, 픽셀의 미세한 명암(얼굴 주름,
     글자 획, 사진 입자)은 그대로 남는다. (고주파 디테일 보존)
   ══════════════════════════════════════════════════════════════ */
export function reduceGlare(srcCanvas, opts = {}) {
  const w = srcCanvas.width, h = srcCanvas.height;
  const out = copyCanvas(srcCanvas);
  if (w < 16 || h < 16) return out;

  const ctx = out.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const amount = typeof opts.amount === 'number' ? clamp(opts.amount, 0, 1) : 0.9;

  const BLK = 8;                                   // 주변색을 재는 격자 크기
  const gw = Math.ceil(w / BLK), gh = Math.ceil(h / BLK);
  const cells = gw * gh;
  const sum = new Float32Array(cells * 3);
  const wgt = new Float32Array(cells);
  const asum = new Float32Array(cells * 3);       // 반사 포함 '그 부위 실제 밝기' 누적
  const acnt = new Float32Array(cells);
  let hit = 0;

  // 아주 밝고 색기가 거의 없는 픽셀 = 반사 후보 (0~1)
  const glareMask = (r, g, b) => {
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const sat = mx > 8 ? (mx - mn) / mx : 0;
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    return smooth(196, 246, l) * (1 - smooth(0.07, 0.28, sat));
  };

  // ── 1) 반사 마스크 + 격자 누적 ──────────────────────────────
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const by = (y / BLK) | 0;
    for (let x = 0; x < w; x++) {
      const i = (row + x) * 4;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const m = glareMask(r, g, b);
      if (m > 0.02) hit++;
      const bi = by * gw + ((x / BLK) | 0);
      const ww = (1 - m) * (1 - m);               // 반사 기운이 짙은 픽셀은 거의 빼고 본다
      const b3 = bi * 3;
      sum[b3] += r * ww;
      sum[b3 + 1] += g * ww;
      sum[b3 + 2] += b * ww;
      wgt[bi] += ww;
      asum[b3] += r;
      asum[b3 + 1] += g;
      asum[b3 + 2] += b;
      acnt[bi] += 1;
    }
  }
  if (hit < w * h * 0.0015) return out;            // 반사가 거의 없으면 그대로

  // ── 2) 반사에 가려진 칸은 이웃 칸 값으로 메운다 ─────────────
  //    (깨끗한 픽셀이 35% 미만인 칸은 믿지 않고 '가려진 칸'으로 본다)
  const col = new Float32Array(cells * 3);
  const filled = new Uint8Array(cells);
  const MIN_CLEAN = BLK * BLK * 0.3;
  let fillCount = 0;
  let gsr = 0, gsg = 0, gsb = 0, gsw = 0;
  for (let k = 0; k < cells; k++) {
    if (wgt[k] >= MIN_CLEAN) {
      col[k * 3] = sum[k * 3] / wgt[k];
      col[k * 3 + 1] = sum[k * 3 + 1] / wgt[k];
      col[k * 3 + 2] = sum[k * 3 + 2] / wgt[k];
      filled[k] = 1;
      fillCount++;
      gsr += col[k * 3]; gsg += col[k * 3 + 1]; gsb += col[k * 3 + 2]; gsw++;
    }
  }
  // 참고할 만한 주변 정보가 너무 적으면(사진 대부분이 반사) 손대지 않는다
  if (fillCount < cells * 0.05) return out;

  const meanR = gsr / gsw, meanG = gsg / gsw, meanB = gsb / gsw;
  for (let pass = 0; pass < 24 && fillCount < cells; pass++) {
    const add = [];
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const k = y * gw + x;
        if (filled[k]) continue;
        let r = 0, g = 0, b = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            const nk = ny * gw + nx;
            if (!filled[nk]) continue;
            const wd = 1 / (dx * dx + dy * dy);
            r += col[nk * 3] * wd; g += col[nk * 3 + 1] * wd; b += col[nk * 3 + 2] * wd; n += wd;
          }
        }
        if (n) add.push(k, r / n, g / n, b / n);
      }
    }
    if (!add.length) break;
    for (let i = 0; i < add.length; i += 4) {
      const k = add[i];
      col[k * 3] = add[i + 1]; col[k * 3 + 1] = add[i + 2]; col[k * 3 + 2] = add[i + 3];
      filled[k] = 1; fillCount++;
    }
  }
  for (let k = 0; k < cells; k++) {
    if (!filled[k]) { col[k * 3] = meanR; col[k * 3 + 1] = meanG; col[k * 3 + 2] = meanB; }
  }

  // ── 3) 격자를 번지게 해서 '반사 없었을 때의 밝기/색' 필드 만들기 ──
  const rs = clamp(Math.round(Math.min(w, h) / 12 / BLK), 1, 12);
  const blurred = new Float32Array(cells * 3);
  boxBlurGrid(col, blurred, gw, gh, rs);

  // 그 부위가 실제로 얼마나 밝은지(반사 포함) — 8px 칸 평균이라 세부 디테일은 섞이지 않는다
  const patch = new Float32Array(cells * 3);
  for (let k = 0; k < cells; k++) {
    const n = acnt[k] || 1;
    const l = 0.299 * asum[k * 3] + 0.587 * asum[k * 3 + 1] + 0.114 * asum[k * 3 + 2];
    const v = l / n;
    patch[k * 3] = v; patch[k * 3 + 1] = v; patch[k * 3 + 2] = v;
  }
  const patchSoft = new Float32Array(cells * 3);
  boxBlurGrid(patch, patchSoft, gw, gh, 1);

  // ── 4) 반사 픽셀만 밝기를 눌러 준다 (색기는 주변색으로) ──────
  //    밝기 하강량은 8px 칸 단위로 천천히 변하는 '베일' 량이라,
  //    그 안의 얼굴 주름·글자 획 같은 미세 명암은 그대로 남는다.
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const gy = (y + 0.5) / BLK - 0.5;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const i = idx * 4;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const m = glareMask(r, g, b);
      if (m <= 0.01) continue;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const u = (x + 0.5) / BLK - 0.5;
      const s = sampleGrid(blurred, gw, gh, u, gy);
      const sl = 0.299 * s[0] + 0.587 * s[1] + 0.114 * s[2];
      const pl = sampleGrid(patchSoft, gw, gh, u, gy)[0];
      const excess = pl - sl;
      if (excess <= 6) continue;
      // 주변보다 훨씬 밝으면 반사가 아니라 원래 흰 피사체일 수 있으니 세게 보지 않는다
      const ramp = smooth(6, 20, excess) * (1 - 0.85 * smooth(78, 140, excess));
      const k = m * amount * ramp;
      if (k <= 0.002) continue;
      const drop = Math.min(excess * 0.85 * k, 46);
      const tint = 0.3 * k;
      const cr = r - l, cg = g - l, cb = b - l;
      const sr = s[0] - sl, sg = s[1] - sl, sb = s[2] - sl;
      d[i] = l - drop + cr * (1 - tint) + sr * tint;
      d[i + 1] = l - drop + cg * (1 - tint) + sg * tint;
      d[i + 2] = l - drop + cb * (1 - tint) + sb * tint;
    }
  }

  ctx.putImageData(img, 0, 0);
  return out;
}

/** 3채널 격자 박스 블러(가장자리는 값 유지) */
function boxBlurGrid(src, dst, gw, gh, r) {
  if (r <= 0) { dst.set(src); return; }
  const tmp = new Float32Array(src.length);
  const win = r * 2 + 1;
  for (let y = 0; y < gh; y++) {
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) acc += src[(y * gw + clamp(k, 0, gw - 1)) * 3 + c];
      for (let x = 0; x < gw; x++) {
        tmp[(y * gw + x) * 3 + c] = acc / win;
        const outX = clamp(x - r, 0, gw - 1), inX = clamp(x + r + 1, 0, gw - 1);
        acc += src[(y * gw + inX) * 3 + c] - src[(y * gw + outX) * 3 + c];
      }
    }
  }
  for (let x = 0; x < gw; x++) {
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) acc += tmp[(clamp(k, 0, gh - 1) * gw + x) * 3 + c];
      for (let y = 0; y < gh; y++) {
        dst[(y * gw + x) * 3 + c] = acc / win;
        const outY = clamp(y - r, 0, gh - 1), inY = clamp(y + r + 1, 0, gh - 1);
        acc += tmp[(inY * gw + x) * 3 + c] - tmp[(outY * gw + x) * 3 + c];
      }
    }
  }
}

/** 격자 bilinear 샘플 */
function sampleGrid(grid, gw, gh, u, v) {
  const x0 = clamp(Math.floor(u), 0, gw - 1), y0 = clamp(Math.floor(v), 0, gh - 1);
  const x1 = clamp(x0 + 1, 0, gw - 1), y1 = clamp(y0 + 1, 0, gh - 1);
  const fx = clamp01(u - x0), fy = clamp01(v - y0);
  const i00 = (y0 * gw + x0) * 3, i10 = (y0 * gw + x1) * 3;
  const i01 = (y1 * gw + x0) * 3, i11 = (y1 * gw + x1) * 3;
  const a = 1 - fx, b = fx, c = 1 - fy, e = fy;
  return [
    grid[i00] * a * c + grid[i10] * b * c + grid[i01] * a * e + grid[i11] * b * e,
    grid[i00 + 1] * a * c + grid[i10 + 1] * b * c + grid[i01 + 1] * a * e + grid[i11 + 1] * b * e,
    grid[i00 + 2] * a * c + grid[i10 + 2] * b * c + grid[i01 + 2] * a * e + grid[i11 + 2] * b * e,
  ];
}

/* ══════════════════════════════════════════════════════════════
   ② 낡은 사진 색 복원 (기존)
   ══════════════════════════════════════════════════════════════ */
export function enhanceCanvas(srcCanvas, opts = {}) {
  const w = srcCanvas.width, h = srcCanvas.height;
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(srcCanvas, 0, 0);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const px = w * h;

  // ── 히스토그램 ──────────────────────────────
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const lumHist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    hist[0][r]++; hist[1][g]++; hist[2][b]++;
    lumHist[(0.299 * r + 0.587 * g + 0.114 * b) | 0]++;
  }

  const lo = [0, 0, 0], hi = [255, 255, 255];
  for (let c = 0; c < 3; c++) {
    lo[c] = percentileOf(hist[c], px, 0.006);
    hi[c] = Math.max(lo[c] + 12, percentileOf(hist[c], px, 0.994));
  }

  // ── 화이트밸런스: 밝은 영역(상위 8%)을 기준으로 '살짝만' 중화 ──
  //    (밝은 곳이 하얗지 않은 사진에서 색이 차갑게 뒤집히지 않도록)
  const brightCut = percentileOf(lumHist, px, 0.92);
  let sr = 0, sg = 0, sb = 0, cnt = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    if (0.299 * r + 0.587 * g + 0.114 * b >= brightCut) { sr += r; sg += g; sb += b; cnt++; }
  }
  let gains = [1, 1, 1];
  if (cnt > px * 0.005) {
    const mr = sr / cnt, mg = sg / cnt, mb = sb / cnt;
    const ref = (mr + mg + mb) / 3;
    if (mr > 4 && mg > 4 && mb > 4) {
      gains = [ref / mr, ref / mg, ref / mb].map((g) => clamp(1 + (g - 1) * 0.3, 0.94, 1.08));
    }
  }

  // ── 바랜 정도에 따라 강도 조절 ──────────────────
  const spread = ((hi[0] - lo[0]) + (hi[1] - lo[1]) + (hi[2] - lo[2])) / 3 / 255;
  let strength = clamp(1.0 - Math.max(0, spread - 0.62) * 1.5, 0.45, 0.9);
  if (typeof opts.strength === 'number') strength = clamp(opts.strength, 0, 1);

  // ── 채널별 LUT ──────────────────────────────
  const lut = [new Uint8Array(256), new Uint8Array(256), new Uint8Array(256)];
  for (let c = 0; c < 3; c++) {
    const range = Math.max(12, hi[c] - lo[c]);
    for (let v = 0; v < 256; v++) {
      const stretched = 14 + ((v - lo[c]) / range) * 226;
      const white = stretched * gains[c];
      const mixed = v + (white - v) * strength;
      lut[c][v] = clamp(Math.round(mixed), 0, 255);
    }
  }

  // ── 적용 + 채도 (strength 에 비례) ──────────────
  const sat = 1 + 0.12 * strength;
  for (let i = 0; i < d.length; i += 4) {
    let r = lut[0][d[i]], g = lut[1][d[i + 1]], b = lut[2][d[i + 2]];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    r = l + (r - l) * sat;
    g = l + (g - l) * sat;
    b = l + (b - l) * sat;
    // 하이라이트는 부드럽게 눌러 흰색이 타지 않게
    d[i] = knee(r);
    d[i + 1] = knee(g);
    d[i + 2] = knee(b);
  }

  ctx.putImageData(img, 0, 0);
  return out;
}

/* ══════════════════════════════════════════════════════════════
   ③ 카메라·필름 룩
   ══════════════════════════════════════════════════════════════ */
export const LOOKS = [
  { id: 'original', name: '원본 그대로', era: '원본', title: '원본 그대로', meta: '자르기 + 빛반사 완화만', short: '원본 그대로', bar: '원본', chip: '#c3bbad' },
  { id: 'leica', name: '70~80s · 흑백 인화 (Leica Monochrom)', era: '70–80s', title: '흑백 인화', meta: 'Leica Monochrom', short: '70~80s · 흑백 인화', bar: '70s 흑백', chip: '#8b8781' },
  { id: 'kodak', name: '80s · Kodak Gold 200', era: '80s', title: 'Kodak Gold 200', meta: '따뜻한 황금빛 가족앨범', short: '80s · Kodak Gold 200', bar: '80s 코닥', chip: '#d7b267' },
  { id: 'pana', name: '90s · Panasonic C-Print (Color 100)', era: '90s', title: 'Panasonic C-Print', meta: 'Color 100 · 차분한 인화지 톤', short: '90s · Panasonic C-Print', bar: '90s 필름', chip: '#a8bdb4' },
  { id: 'ccd', name: '00s · CCD R 빈티지 디카', era: '00s', title: 'CCD R', meta: '빈티지 디카 · 쨍한 발색', short: '00s · CCD R', bar: '00s CCD', chip: '#8ec8c2' },
  { id: 'canon', name: '현재 · Canon R5 II + 50mm F1.8', era: '지금', title: 'Canon R5 II', meta: '50mm F1.8 · 맑고 또렷', short: '지금 · Canon R5 II', bar: 'R5 II', chip: '#a9c0cf' },
];

const LOOK_SPECS = {
  canon: {
    gain: [0.955, 1.0, 1.042],
    curve: [-0.004, 0.502, 1.004],
    sat: 1.06,
    shadowTint: [0, 0.004, 0.014],
    highTint: [-0.005, 0.003, 0.008],
    sharpen: 0.6,
    grain: 0,
    vignette: 0.02,
  },
  ccd: {
    gain: [1.0, 1.0, 1.004],
    curve: [-0.032, 0.505, 1.035],
    sat: 1.3,
    shadowTint: [0.004, 0.002, 0.02],
    highTint: [-0.006, 0.01, 0.018],
    sharpen: 0.85,
    grain: 1.6,
    vignette: 0.1,
  },
  // 80년대 가족앨범 — Kodak Gold 200: 따뜻한 황금빛, 살짝 뜬 암부, 고운 입자
  kodak: {
    gain: [1.058, 1.004, 0.898],
    curve: [0.056, 0.5, 0.986],
    sat: 1.09,
    shadowTint: [0.022, 0.008, -0.012],
    highTint: [0.014, 0.006, -0.022],
    sharpen: 0.3,
    grain: 4.6,
    vignette: 0.06,
  },
  // 90년대 동네 사진관 C-Print 인화지 — 차분하고 살짝 푸른 암부, 부드러운 입자
  pana: {
    gain: [1.012, 1.0, 0.988],
    curve: [0.05, 0.492, 0.975],
    sat: 0.92,
    shadowTint: [0.01, 0.006, 0.018],
    highTint: [0.004, 0.002, 0.0],
    sharpen: 0.25,
    grain: 3.4,
    vignette: 0.05,
  },
  // 70~80년대 흑백 인화 — 깊고 묵직한 계조
  leica: {
    mono: true,
    curve: [-0.014, 0.468, 0.996],
    sharpen: 0.62,
    grain: 3.4,
    vignette: 0.05,
  },
};

function buildLookLut(spec, channel) {
  const lut = new Uint8ClampedArray(256);
  const [lo, mid, hi] = spec.curve;
  const gain = channel == null ? 1 : (spec.gain ? spec.gain[channel] : 1);
  for (let v = 0; v < 256; v++) {
    const x = clamp01((v / 255) * gain);
    const y = x <= 0.5
      ? lo + (mid - lo) * smoothstep01(x / 0.5)
      : mid + (hi - mid) * smoothstep01((x - 0.5) / 0.5);
    lut[v] = Math.round(clamp01(y) * 255);
  }
  return lut;
}

/** 휘도 기준 언샤프 마스크 (색은 건드리지 않고 명암만 또렷하게)
 *  — 줄 단위로 계산해 메모리를 적게 쓴다 (2400px 사진도 부담 없음) */
function unsharpLuma(d, w, h, amount) {
  if (amount <= 0) return;
  const hRow = (y, out) => {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const xl = x > 0 ? x - 1 : 0;
      const xr = x + 1 < w ? x + 1 : x;
      const il = (row + xl) * 4, ic = (row + x) * 4, ir = (row + xr) * 4;
      const a = 0.299 * d[il] + 0.587 * d[il + 1] + 0.114 * d[il + 2];
      const b = 0.299 * d[ic] + 0.587 * d[ic + 1] + 0.114 * d[ic + 2];
      const c = 0.299 * d[ir] + 0.587 * d[ir + 1] + 0.114 * d[ir + 2];
      out[x] = (a + 2 * b + c) * 0.25;
    }
  };
  let prev = new Float32Array(w);
  let cur = new Float32Array(w);
  let next = new Float32Array(w);
  hRow(0, prev);
  hRow(h > 1 ? 1 : 0, cur);
  hRow(h > 2 ? 2 : h - 1, next);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = (row + x) * 4;
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const blur = (prev[x] + 2 * cur[x] + next[x]) * 0.25;
      const detail = (l - blur) * amount;
      if (detail === 0) continue;
      d[i] = clamp(d[i] + detail, 0, 255);
      d[i + 1] = clamp(d[i + 1] + detail, 0, 255);
      d[i + 2] = clamp(d[i + 2] + detail, 0, 255);
    }
    if (y + 1 < h) {
      const t = prev; prev = cur; cur = next; next = t;
      hRow(Math.min(y + 2, h - 1), next);
    }
  }
}

/** 결정적(항상 같은) 입자 — 미리보기와 결과가 흔들리지 않게 */
function addGrain(d, w, h, amount, seed) {
  if (amount <= 0) return;
  const amp = amount * clamp(900 / Math.max(w, h), 0.6, 1.35);
  const s = (seed >>> 0) || 0x9e3779b9;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = (x * 374761393 + y * 668265263 + s) >>> 0;
      v = (v ^ (v >>> 13)) >>> 0;
      v = (v * 1274126177) >>> 0;
      const noise = ((v >>> 9) / 8388608 - 0.5) * 2; // -1..1
      const i = (y * w + x) * 4;
      d[i] = clamp(d[i] + noise * amp, 0, 255);
      d[i + 1] = clamp(d[i + 1] + noise * amp, 0, 255);
      d[i + 2] = clamp(d[i + 2] + noise * amp, 0, 255);
    }
  }
}

function addVignette(d, w, h, amount) {
  if (amount <= 0) return;
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  const maxR2 = cx * cx + cy * cy || 1;
  for (let y = 0; y < h; y++) {
    const dy = y - cy;
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const t = (dx * dx + dy * dy) / maxR2;
      const f = 1 - amount * Math.pow(t, 1.5);
      const i = (y * w + x) * 4;
      d[i] = clamp(d[i] * f, 0, 255);
      d[i + 1] = clamp(d[i + 1] * f, 0, 255);
      d[i + 2] = clamp(d[i + 2] * f, 0, 255);
    }
  }
}

/** 룩 이름(파일·CSV 기록용) */
export function lookName(id) {
  const l = LOOKS.find((x) => x.id === id);
  return l ? l.name : LOOKS[0].name;
}

/** 룩을 적용한 새 캔버스를 돌려준다. 'original' 이면 밝기·색을 건드리지 않는다. */
export function applyLook(srcCanvas, lookId) {
  const out = copyCanvas(srcCanvas);
  const spec = LOOK_SPECS[lookId];
  if (!spec) return out;

  const w = out.width, h = out.height;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;

  if (spec.mono) {
    const lut = buildLookLut(spec, null);
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const v = lut[l | 0];
      d[i] = v; d[i + 1] = v; d[i + 2] = v;
    }
  } else {
    const lutR = buildLookLut(spec, 0), lutG = buildLookLut(spec, 1), lutB = buildLookLut(spec, 2);
    const sat = spec.sat || 1;
    const sh = spec.shadowTint || [0, 0, 0];
    const hiT = spec.highTint || [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) {
      let r = lutR[d[i]], g = lutG[d[i + 1]], b = lutB[d[i + 2]];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      r = l + (r - l) * sat;
      g = l + (g - l) * sat;
      b = l + (b - l) * sat;
      const t = l / 255;
      const sw = (1 - t) * (1 - t) * 255;   // 암부 가중
      const hw = t * t * 255;               // 명부 가중
      d[i] = clamp(r + sh[0] * sw + hiT[0] * hw, 0, 255);
      d[i + 1] = clamp(g + sh[1] * sw + hiT[1] * hw, 0, 255);
      d[i + 2] = clamp(b + sh[2] * sw + hiT[2] * hw, 0, 255);
    }
  }

  unsharpLuma(d, w, h, spec.sharpen || 0);
  addGrain(d, w, h, spec.grain || 0, 0x5bd1e995 + lookId.length * 977);
  addVignette(d, w, h, spec.vignette || 0);

  ctx.putImageData(img, 0, 0);
  return out;
}
