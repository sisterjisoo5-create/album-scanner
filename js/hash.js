/**
 * hash.js — 지각 해시(pHash) + 차이 해시(dHash)로 사진 중복을 찾습니다.
 * 모두 64비트 지문이라 해밍 거리로 비교합니다.
 */

const DCT_N = 32;
const HASH_N = 8;

let cosTable = null;
function buildCos() {
  if (cosTable) return cosTable;
  cosTable = [];
  for (let u = 0; u < DCT_N; u++) {
    const row = new Float32Array(DCT_N);
    for (let x = 0; x < DCT_N; x++) row[x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_N));
    cosTable.push(row);
  }
  return cosTable;
}

function dct2d(src) {
  const cos = buildCos();
  const N = DCT_N;
  const tmp = new Float32Array(N * N);
  const out = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let u = 0; u < N; u++) {
      let s = 0;
      const cy = cos[u];
      for (let x = 0; x < N; x++) s += src[y * N + x] * cy[x];
      tmp[y * N + u] = s;
    }
  }
  for (let u = 0; u < N; u++) {
    for (let v = 0; v < N; v++) {
      let s = 0;
      const cv = cos[v];
      for (let y = 0; y < N; y++) s += tmp[y * N + u] * cv[y];
      out[v * N + u] = s;
    }
  }
  return out;
}

function grayOf(source, size) {
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  // 가장자리 테두리·여백 차이에 흔들리지 않도록 가운데 88%만 본다
  const cw = source.width * 0.88, ch = source.height * 0.88;
  ctx.drawImage(source, (source.width - cw) / 2, (source.height - ch) / 2, cw, ch, 0, 0, size, size);
  const p = ctx.getImageData(0, 0, size, size).data;
  const g = new Float32Array(size * size);
  let sum = 0;
  for (let i = 0; i < size * size; i++) {
    g[i] = 0.299 * p[i * 4] + 0.587 * p[i * 4 + 1] + 0.114 * p[i * 4 + 2];
    sum += g[i];
  }
  // 밝기·대비를 맞춰 두면 같은 사진을 다르게 찍어도 지문이 비슷해집니다.
  const mean = sum / g.length;
  let varsum = 0;
  for (let i = 0; i < g.length; i++) { const d = g[i] - mean; varsum += d * d; }
  const std = Math.sqrt(varsum / g.length) || 1;
  for (let i = 0; i < g.length; i++) {
    g[i] = Math.max(0, Math.min(255, ((g[i] - mean) / std) * 34 + 128));
  }
  return g;
}

function toHex(bits) {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    let v = 0;
    for (let k = 0; k < 4; k++) v = (v << 1) | (bits[i + k] ? 1 : 0);
    hex += v.toString(16);
  }
  return hex;
}

function pHashOf(gray) {
  const coef = dct2d(gray);
  const vals = [];
  for (let y = 0; y < HASH_N; y++) {
    for (let x = 0; x < HASH_N; x++) {
      if (x === 0 && y === 0) continue;
      vals.push(coef[y * DCT_N + x]);
    }
  }
  const sorted = vals.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return toHex(vals.map((v) => v > median));
}

function dHashOf(source) {
  const g = grayOf(source, 9); // 9x9 → 가로 비교로 8x8 비트
  const bits = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits.push(g[y * 9 + x] > g[y * 9 + x + 1]);
  }
  return toHex(bits);
}

const pop32 = (x) => {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return (x * 0x01010101) >>> 24;
};

function split64(hex) {
  const v = BigInt('0x' + hex);
  return [Number(v >> 32n), Number(v & 0xffffffffn)];
}

/** 64비트 지문을 두 개의 32비트로 미리 풀어 둡니다(비교 속도). */
export function prepareHash(h) {
  if (!h._bits) h._bits = { p: split64(h.phash), d: split64(h.dhash) };
  return h._bits;
}

/** 저해상도 밝기 지문(12x12) — 서로 다른 사진이 우연히 비슷한 해시를 갖는 경우를 걸러 냅니다. */
function signatureOf(source) {
  const g = grayOf(source, 12);
  let s = '';
  for (let i = 0; i < g.length; i++) s += String.fromCharCode(Math.max(0, Math.min(255, Math.round(g[i]))));
  try { return btoa(s); } catch (e) { return ''; }
}

/** 두 지문의 상관계수 (-1~1). 지문이 없으면 1(판단 보류). */
export function sigCorrelation(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  let A, B;
  try { A = atob(a); B = atob(b); } catch (e) { return 1; }
  const n = A.length;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < n; i++) {
    const x = A.charCodeAt(i), y = B.charCodeAt(i);
    sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y;
  }
  const cov = sab - (sa * sb) / n;
  const va = saa - (sa * sa) / n;
  const vb = sbb - (sb * sb) / n;
  if (va <= 1e-6 || vb <= 1e-6) return 1;
  return cov / Math.sqrt(va * vb);
}

export function hashCanvas(source) {
  return {
    phash: pHashOf(grayOf(source, DCT_N)),
    dhash: dHashOf(source),
    sig: signatureOf(source),
  };
}

export function hashDistance(a, b) {
  const A = prepareHash(a), B = prepareHash(b);
  const p = pop32((A.p[0] ^ B.p[0]) >>> 0) + pop32((A.p[1] ^ B.p[1]) >>> 0);
  const d = pop32((A.d[0] ^ B.d[0]) >>> 0) + pop32((A.d[1] ^ B.d[1]) >>> 0);
  return { p, d };
}

/** 0~1 유사도 (pHash 기준, dHash가 더 가까우면 그쪽 사용) */
export function hashSimilarity(dist) {
  const byP = 1 - dist.p / 64;
  const byD = 1 - dist.d / 32;
  return Math.max(0, Math.min(1, Math.max(byP, byD)));
}
