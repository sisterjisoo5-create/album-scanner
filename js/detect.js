/**
 * detect.js — 앨범 페이지에서 사진(직사각형)을 찾아 반듯하게 잘라 냅니다.
 * 외부 라이브러리 없이 브라우저 안에서만 도는 순수 JS 비전 엔진:
 *   그레이스케일 → 조명 평탄화(그림자·반사 완화, shadow.js) → 가우시안
 *   → Sobel 경사 + 비최대억제 + 히스테리시스 → 연결요소
 *   → 볼록껍질 → 최소 넓이 사각형 → 네 변 정밀 재적합(원근 보정) → 원근 변환 크롭
 */

import { flattenIllumination } from './shadow.js';

/* ── 준비 (엔진은 즉시 사용 가능) ─────────────── */
export function prepareEngine() {
  return Promise.resolve(true);
}

/* ── 기본 유틸 ─────────────────────────────── */
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function orderCorners(pts) {
  const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
  const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
  const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let idx = 0, best = Infinity;
  sorted.forEach((p, i) => { const s = p.x + p.y; if (s < best) { best = s; idx = i; } });
  const r = sorted.slice(idx).concat(sorted.slice(0, idx));
  const cross = (r[1].x - r[0].x) * (r[2].y - r[1].y) - (r[1].y - r[0].y) * (r[2].x - r[1].x);
  return cross < 0 ? [r[0], r[3], r[2], r[1]] : r;
}

function polygonArea(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

function polygonCentroid(poly) {
  return {
    x: poly.reduce((s, p) => s + p.x, 0) / poly.length,
    y: poly.reduce((s, p) => s + p.y, 0) / poly.length,
  };
}

/** 볼록 사각형 교집합 면적 (Sutherland–Hodgman) */
function intersectArea(subject, clip) {
  let output = subject;
  for (let i = 0; i < clip.length && output.length; i++) {
    const a = clip[i], b = clip[(i + 1) % clip.length];
    const input = output;
    output = [];
    const inside = (p) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) >= 0;
    for (let j = 0; j < input.length; j++) {
      const cur = input[j], prev = input[(j + input.length - 1) % input.length];
      const curIn = inside(cur), prevIn = inside(prev);
      if (curIn) {
        if (!prevIn) output.push(lineIntersect(prev, cur, a, b));
        output.push(cur);
      } else if (prevIn) {
        output.push(lineIntersect(prev, cur, a, b));
      }
    }
  }
  return output.length >= 3 ? polygonArea(output) : 0;
}

function lineIntersect(p1, p2, p3, p4) {
  const d = (p1.x - p2.x) * (p3.y - p4.y) - (p1.y - p2.y) * (p3.x - p4.x);
  if (Math.abs(d) < 1e-9) return { x: p2.x, y: p2.y };
  const a = p1.x * p2.y - p1.y * p2.x;
  const b = p3.x * p4.y - p3.y * p4.x;
  return {
    x: (a * (p3.x - p4.x) - (p1.x - p2.x) * b) / d,
    y: (a * (p3.y - p4.y) - (p1.y - p2.y) * b) / d,
  };
}

function iou(a, b) {
  const inter = intersectArea(a, b);
  const uni = polygonArea(a) + polygonArea(b) - inter;
  return uni <= 0 ? 0 : inter / uni;
}

function centerInside(inner, outer) {
  const c = polygonCentroid(inner);
  let sign = 0;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i], b = outer[(i + 1) % outer.length];
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (Math.abs(cross) < 1e-9) continue;
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/* ── 이미지 → 그레이스케일 ───────────────────── */
function grayFromCanvas(canvas, maxSide) {
  const k = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * k));
  const h = Math.max(1, Math.round(canvas.height * k));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  }
  return { gray, w, h, scale: k };
}

/** 5x5 가우시안(1,4,6,4,1) 분리 블러 */
function blur5(gray, w, h) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const K = [1, 4, 6, 4, 1];
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let t = -2; t <= 2; t++) {
        const xx = x + t < 0 ? 0 : x + t >= w ? w - 1 : x + t;
        s += gray[row + xx] * K[t + 2];
      }
      tmp[row + x] = s / 16;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let t = -2; t <= 2; t++) {
        const yy = y + t < 0 ? 0 : y + t >= h ? h - 1 : y + t;
        s += tmp[yy * w + x] * K[t + 2];
      }
      out[y * w + x] = s / 16;
    }
  }
  return out;
}

/** Sobel 경사 → 비최대억제 → 히스테리시스 (1px 두께 경계) */
function edgeMask(gray, w, h, lo, hi) {
  const mag = new Float32Array(w * h);
  const ang = new Uint8Array(w * h); // 0:0°, 1:45°, 2:90°, 3:135°
  for (let y = 0; y < h; y++) {
    const y0 = y > 0 ? y - 1 : 0, y2 = y < h - 1 ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const x0 = x > 0 ? x - 1 : 0, x2 = x < w - 1 ? x + 1 : w - 1;
      const a = gray[y0 * w + x0], b = gray[y0 * w + x], c = gray[y0 * w + x2];
      const d = gray[y * w + x0], f = gray[y * w + x2];
      const g = gray[y2 * w + x0], i = gray[y2 * w + x], k = gray[y2 * w + x2];
      const gx = (c + 2 * f + k) - (a + 2 * d + g);
      const gy = (g + 2 * i + k) - (a + 2 * b + c);
      const m = Math.abs(gx) + Math.abs(gy);
      mag[y * w + x] = m;
      let deg = (Math.atan2(gy, gx) * 180) / Math.PI;
      if (deg < 0) deg += 180;
      ang[y * w + x] = deg < 22.5 || deg >= 157.5 ? 0 : deg < 67.5 ? 1 : deg < 112.5 ? 2 : 3;
    }
  }

  const mask = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      const m = mag[p];
      if (m <= lo) continue;
      let n1, n2;
      switch (ang[p]) {
        case 0: n1 = p - 1; n2 = p + 1; break;
        case 1: n1 = p - w - 1; n2 = p + w + 1; break;
        case 2: n1 = p - w; n2 = p + w; break;
        default: n1 = p - w + 1; n2 = p + w - 1;
      }
      if (m >= mag[n1] && m >= mag[n2]) mask[p] = m > hi ? 2 : 1; // 2=강한 경계
    }
  }

  // 히스테리시스: 강한 경계와 이어진 약한 경계만 남김
  const out = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0;
  for (let p = 0; p < mask.length; p++) if (mask[p] === 2) { out[p] = 1; stack[sp++] = p; }
  while (sp) {
    const p = stack[--sp];
    const x = p % w, y = (p / w) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (mask[q] === 1 && !out[q]) { out[q] = 1; stack[sp++] = q; }
      }
    }
  }
  return out;
}

/** 3x3 팽창 (끊긴 테두리 잇기) */
function dilate3(mask, w, h, iter) {
  let cur = mask;
  for (let it = 0; it < iter; it++) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (cur[p]) { next[p] = 1; continue; }
        let on = 0;
        for (let dy = -1; dy <= 1 && !on; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            if (cur[ny * w + nx]) { on = 1; break; }
          }
        }
        if (on) next[p] = 1;
      }
    }
    cur = next;
  }
  return cur;
}

/* ── 연결 요소 / 껍질 / 사각형 ─────────────────── */
function components(mask, w, h, minPixels) {
  const labels = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  const comps = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start] >= 0) continue;
    const id = comps.length;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = id;
    const pts = [];
    let minX = w, minY = h, maxX = -1, maxY = -1;
    while (sp) {
      const p = stack[--sp];
      const x = p % w, y = (p / w) | 0;
      pts.push(x, y);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (mask[q] && labels[q] < 0) { labels[q] = id; stack[sp++] = q; }
        }
      }
    }
    comps.push({ pts: Int32Array.from(pts), minX, minY, maxX, maxY, area: pts.length / 2 });
  }
  return comps.filter((c) => c.area >= minPixels);
}

function convexHull(pts) {
  const n = pts.length / 2;
  if (n < 3) return [];
  const order = new Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => (pts[a * 2] - pts[b * 2]) || (pts[a * 2 + 1] - pts[b * 2 + 1]));
  const cross = (o, a, b) =>
    (pts[a * 2] - pts[o * 2]) * (pts[b * 2 + 1] - pts[o * 2 + 1]) -
    (pts[a * 2 + 1] - pts[o * 2 + 1]) * (pts[b * 2] - pts[o * 2]);

  const lower = [];
  for (const i of order) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], i) <= 0) lower.pop();
    lower.push(i);
  }
  const upper = [];
  for (let k = order.length - 1; k >= 0; k--) {
    const i = order[k];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], i) <= 0) upper.pop();
    upper.push(i);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper).map((i) => ({ x: pts[i * 2], y: pts[i * 2 + 1] }));
}

function minAreaRect(hull) {
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const ex = b.x - a.x, ey = b.y - a.y;
    const len = Math.hypot(ex, ey);
    if (len < 1e-6) continue;
    const ux = ex / len, uy = ey / len, vx = -uy, vy = ux;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of hull) {
      const u = p.x * ux + p.y * uy, v = p.x * vx + p.y * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) {
      best = { area, ux, uy, vx, vy, minU, maxU, minV, maxV, w: maxU - minU, h: maxV - minV };
    }
  }
  return best;
}

/** 축(u,v)에서 네 변을 정밀하게 다시 맞춰 원근까지 보정 */
function refineCorners(comp, rect) {
  const { ux, uy, vx, vy, minU, maxU, minV, maxV, w, h } = rect;
  const tol = Math.max(1.8, Math.min(w, h) * 0.012);
  const pts = comp.pts;
  const n = pts.length / 2;

  // 변별 점 모으기 (uMin, uMax, vMin, vMax)
  const su = [[], []], sv = [[], []];
  for (let i = 0; i < n; i++) {
    const x = pts[i * 2], y = pts[i * 2 + 1];
    const u = x * ux + y * uy, v = x * vx + y * vy;
    if (u - minU < tol) su[0].push([v, u]);
    if (maxU - u < tol) su[1].push([v, u]);
    if (v - minV < tol) sv[0].push([u, v]);
    if (maxV - v < tol) sv[1].push([u, v]);
  }
  const fit = (pairs) => {
    if (pairs.length < 8) return null;
    let n2 = pairs.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const [x, y] of pairs) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
    const den = n2 * sxx - sx * sx;
    if (Math.abs(den) < 1e-6) return null;
    const a = (n2 * sxy - sx * sy) / den;
    const b = (sy - a * sx) / n2;
    return { a, b }; // y = a*x + b
  };
  const uMin = fit(su[0]), uMax = fit(su[1]), vMin = fit(sv[0]), vMax = fit(sv[1]);
  if (!uMin || !uMax || !vMin || !vMax) return null;

  const inter = (ul, vl) => {
    // u = a1*v + b1, v = a2*u + b2
    const den = 1 - ul.a * vl.a;
    if (Math.abs(den) < 1e-6) return null;
    const u = (ul.a * vl.b + ul.b) / den;
    const v = vl.a * u + vl.b;
    return { u, v };
  };
  const uv = [inter(uMin, vMin), inter(uMax, vMin), inter(uMax, vMax), inter(uMin, vMax)];
  if (uv.some((p) => !p || !isFinite(p.u) || !isFinite(p.v))) return null;

  const corners = uv.map((p) => ({
    x: p.u * ux + p.v * vx,
    y: p.u * uy + p.v * vy,
  }));
  const area = polygonArea(orderCorners(corners));
  if (area < rect.area * 0.72 || area > rect.area * 1.35) return null;
  return orderCorners(corners);
}

/* ── 후보 사각형 수집 ─────────────────────────── */
const PRESETS = {
  normal: [[25, 75, 1], [38, 112, 0]],
  sensitive: [[16, 50, 1], [25, 75, 1]],
  strict: [[38, 112, 0], [55, 150, 0]],
};

function candidatesFromMask(mask, w, h, W, H) {
  const imgArea = W * H;
  const scale = W / w;
  const comps = components(mask, w, h, Math.max(60, Math.round(w * h * 0.00004)));
  const out = [];

  for (const comp of comps) {
    const bw = comp.maxX - comp.minX + 1, bh = comp.maxY - comp.minY + 1;
    if (Math.max(bw, bh) < 40) continue;

    const hull = convexHull(comp.pts);
    if (hull.length < 4) continue;
    const rect = minAreaRect(hull);
    if (!rect) continue;

    const rectW = rect.w * scale, rectH = rect.h * scale;
    const rectArea = rectW * rectH;
    if (rectArea < imgArea * 0.012 || rectArea > imgArea * 0.94) continue;
    if (Math.min(rectW, rectH) < Math.max(W, H) * 0.055) continue;
    const aspect = Math.max(rectW, rectH) / Math.max(1, Math.min(rectW, rectH));
    if (aspect < 0.42 || aspect > 2.9) continue;

    // 테두리(링)다운 밀도인지: 둘레 대비 픽셀 수
    const per = 2 * (rect.w + rect.h);
    const density = comp.area / per;
    if (density < 0.35 || density > 4.6) continue;

    const refined = refineCorners(comp, rect);
    const pts = refined || orderCorners([
      { x: rect.minU * rect.ux + rect.minV * rect.vx, y: rect.minU * rect.uy + rect.minV * rect.vy },
      { x: rect.maxU * rect.ux + rect.minV * rect.vx, y: rect.maxU * rect.uy + rect.minV * rect.vy },
      { x: rect.maxU * rect.ux + rect.maxV * rect.vx, y: rect.maxU * rect.uy + rect.maxV * rect.vy },
      { x: rect.minU * rect.ux + rect.maxV * rect.vx, y: rect.minU * rect.uy + rect.maxV * rect.vy },
    ]).map((p) => ({ x: p.x * scale, y: p.y * scale }));

    // 원본 좌표계로
    const full = refined ? pts.map((p) => ({ x: p.x * scale, y: p.y * scale })) : pts;
    const area = polygonArea(full);
    if (area < imgArea * 0.012) continue;

    out.push({
      pts: full,
      area,
      w: (dist(full[0], full[1]) + dist(full[3], full[2])) / 2,
      h: (dist(full[0], full[3]) + dist(full[1], full[2])) / 2,
    });
  }
  return out;
}

function refineQuads(cands, W, H) {
  const imgArea = W * H;

  // 1) 거의 같은 사각형은 큰 쪽만 남긴다
  cands.sort((a, b) => b.area - a.area);
  const unique = [];
  for (const c of cands) {
    if (unique.some((k) => iou(k.pts, c.pts) > 0.5)) continue;
    unique.push(c);
  }

  // 2) '사진다운' 후보끼리의 포함 관계를 본다
  const isPhotoSized = (q) => q.area > imgArea * 0.035;
  const contains = (big, small) => {
    if (small.area >= big.area * 0.9) return false;
    const c = polygonCentroid(small.pts);
    return centerInside(small.pts, big.pts) || centerInside([c, c, c, c], big.pts);
  };

  const dropped = new Set();
  for (const big of unique) {
    const kids = unique.filter((s) => s !== big && contains(big, s) && isPhotoSized(s));
    if (!kids.length) continue;
    const biggestKid = Math.max(...kids.map((k) => k.area));
    const pageLike = big.area > imgArea * 0.45;
    if (kids.length >= 2 || (pageLike && biggestKid < big.area * 0.6)) dropped.add(big);
  }

  // 3) 남은 것 중, 더 큰 사각형 안에 들어간 작은 조각은 버린다(테두리 안쪽 선 등)
  const kept = unique.filter((q) => !dropped.has(q)).sort((a, b) => b.area - a.area);
  const final = [];
  for (const c of kept) {
    const nested = final.some((k) => contains(k, c) && c.area < k.area * 0.7);
    if (!nested) final.push(c);
  }
  return final;
}

function sortReadingOrder(quads) {
  if (quads.length < 2) return quads;
  const cy = (q) => q.pts.reduce((s, p) => s + p.y, 0) / 4;
  const cx = (q) => q.pts.reduce((s, p) => s + p.x, 0) / 4;
  const hMed = quads.reduce((s, q) => s + q.h, 0) / quads.length;
  const rows = [];
  [...quads].sort((a, b) => cy(a) - cy(b)).forEach((q) => {
    const row = rows.find((r) => Math.abs(r.y - cy(q)) < hMed * 0.55);
    if (row) { row.items.push(q); row.y = (row.y * (row.items.length - 1) + cy(q)) / row.items.length; }
    else rows.push({ y: cy(q), items: [q] });
  });
  return rows.flatMap((r) => r.items.sort((a, b) => cx(a) - cx(b)));
}

/* ── 원근 변환 크롭 ───────────────────────────── */
function solveHomography(src, dst) {
  // src/dst: 4점. dst 좌표에서 src 좌표로 가는 H (8원 연립 1차 방정식)
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = dst[i];
    const { x: X, y: Y } = src[i];
    A.push([x, y, 1, 0, 0, 0, -x * X, -y * X]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -x * Y, -y * Y]); b.push(Y);
  }
  // 가우스 소거
  const n = 8;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    [A[col], A[piv]] = [A[piv], A[col]];
    [b[col], b[piv]] = [b[piv], b[col]];
    const d = A[col][col];
    for (let c = col; c < n; c++) A[col][c] /= d;
    b[col] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col];
      if (!f) continue;
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  return [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1];
}

function warpQuad(srcData, srcW, srcH, quad, maxSide) {
  const [tl, tr, br, bl] = quad;
  const wTop = dist(tl, tr), wBot = dist(bl, br), hL = dist(tl, bl), hR = dist(tr, br);
  let w = Math.round(Math.max(wTop, wBot));
  let h = Math.round(Math.max(hL, hR));
  if (w < 24 || h < 24) return null;
  const k = Math.min(1, maxSide / Math.max(w, h));
  w = Math.max(24, Math.round(w * k));
  h = Math.max(24, Math.round(h * k));

  const H = solveHomography([tl, tr, br, bl], [
    { x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h },
  ]);
  if (!H) return null;

  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ctx = out.getContext('2d');
  const img = ctx.createImageData(w, h);
  const dst = img.data;
  const src = srcData;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = H;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const den = h6 * x + h7 * y + 1;
      const sx = (h0 * x + h1 * y + h2) / den;
      const sy = (h3 * x + h4 * y + h5) / den;
      const px = sx < 0 ? 0 : sx > srcW - 1 ? srcW - 1 : sx;
      const py = sy < 0 ? 0 : sy > srcH - 1 ? srcH - 1 : sy;
      const x0 = px | 0, y0 = py | 0;
      const x1 = x0 < srcW - 1 ? x0 + 1 : x0;
      const y1 = y0 < srcH - 1 ? y0 + 1 : y0;
      const fx = px - x0, fy = py - y0;
      const i00 = (y0 * srcW + x0) * 4, i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4, i11 = (y1 * srcW + x1) * 4;
      const o = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = src[i00 + ch] + (src[i10 + ch] - src[i00 + ch]) * fx;
        const bot = src[i01 + ch] + (src[i11 + ch] - src[i01 + ch]) * fx;
        dst[o + ch] = top + (bot - top) * fy;
      }
      dst[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

/* ── 공개 API ─────────────────────────────── */
export function analyzePage(canvas, { sensitivity = 'normal' } = {}) {
  const W = canvas.width, H = canvas.height;

  // 원본 픽셀(크롭용)
  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = W; fullCanvas.height = H;
  const fctx = fullCanvas.getContext('2d', { willReadFrequently: true });
  fctx.drawImage(canvas, 0, 0);
  const fullData = fctx.getImageData(0, 0, W, H).data;

  // 감지용 축소 그레이 — 조명 평탄화는 이 감지 그레이에만 적용하고
  // 크롭 원본 픽셀(fullData)은 건드리지 않는다
  const detSide = 1000;
  const base = grayFromCanvas(canvas, detSide);
  const flattened = flattenIllumination(base.gray, base.w, base.h);
  const blurred = blur5(flattened, base.w, base.h);

  const cands = [];
  for (const [lo, hi, dil] of PRESETS[sensitivity] || PRESETS.normal) {
    let mask = edgeMask(blurred, base.w, base.h, lo, hi);
    if (dil) mask = dilate3(mask, base.w, base.h, dil);
    cands.push(...candidatesFromMask(mask, base.w, base.h, W, H));
  }

  let quads = refineQuads(cands, W, H);
  quads = sortReadingOrder(quads);

  // 페이지 대부분을 덮는 사각형 하나뿐 → 분리 실패로 본다
  if (quads.length === 1 && quads[0].area > W * H * 0.88) quads = [];

  return {
    quads,
    count: quads.length,
    crop(quad, maxSide = 2600) {
      return warpQuad(fullData, W, H, quad.pts, maxSide);
    },
    fullCrop(maxSide = 2600) {
      const k = Math.min(1, maxSide / Math.max(W, H));
      const out = document.createElement('canvas');
      out.width = Math.round(W * k);
      out.height = Math.round(H * k);
      const ctx = out.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(canvas, 0, 0, out.width, out.height);
      return out;
    },
    dispose() { /* 순수 JS — 정리할 자원 없음 */ },
  };
}
