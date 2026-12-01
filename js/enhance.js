/**
 * enhance.js — 40년 된 빛바랜 사진 보정.
 *   ① 누런 색 제거(자동 화이트밸런스) ② 저대비 늘리기(히스토그램 스트레칭)
 *   ③ 채도 살짝 ④ 바랜 정도에 따라 강도를 자동으로 낮춤
 * 원본은 건드리지 않고 새 캔버스를 돌려줍니다.
 */

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
/** 232 이상은 완만하게 압축 (하이라이트 클리핑 방지) */
const knee = (v) => (v <= 236 ? v : 236 + (v - 236) * 0.4);

function percentileOf(hist, total, p) {
  const target = total * p;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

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
