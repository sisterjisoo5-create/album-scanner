/**
 * shadow.js — 감지용 그레이의 조명 평탄화 (손 그림자·마루 반사 오탐 완화)
 *
 * 손 그림자나 마루 반사는 사진 테두리처럼 1~3px에서 끊기는 단차가 아니라,
 * 수십~수백 px에 걸쳐 완만하게 밝기가 변하는 저주파 조명 변화입니다.
 * 넓은 가우시안 블러로 그 조명 배경을 추정해 빼면(가산형 평탄화)
 *   - 완만한 그림자·반사 경계는 기울기가 눌려 경계로 잡히지 않고,
 *   - 사진 테두리의 날카로운 단차는 배경 추정값이 경계에서 연속이라 그대로 남습니다.
 * 나눗셈(레티넥스) 대신 뺄셈을 쓰는 이유: 밝은 페이지 위 약한 테두리까지
 * 함께 줄여 버리지 않고, 기존 경계 임계값(절대 밝기 단위)을 그대로 쓸 수 있습니다.
 *
 * 감지 전용입니다. 입력 배열은 건드리지 않고 새 배열을 돌려주며,
 * 결과값은 0~255를 벗어날 수 있어 크롭·저장용 픽셀로 쓰면 안 됩니다.
 */

/* 보정 강도: 조명 편차의 70%만 지웁니다. 100%로 지우면 강한 경계 옆에
 * 반대 방향 기울기(후광)가 커져 가짜 테두리가 될 수 있어 여유를 둡니다. */
const STRENGTH = 0.7;

/* 보정량 상한(밝기 단위). 아주 어둡거나 밝은 영역이 넓을 때 페이지와
 * 바닥의 밝기 차까지 전부 지워 버리지 않도록 막습니다. */
const MAX_CORRECTION = 72;

/**
 * 배경 추정 가우시안 σ. 짧은 변의 7.2%를 쓰되 52~60px로 묶습니다.
 * 하한 52px인 이유: 단차 255짜리 최강 경계라도 후광의 Sobel 크기
 * (|gx|+|gy|, 대각선 경계에서 최대)가 약
 * 8√2 × 0.7 × 255 / (√(2π) × 52) ≈ 15.5로, 민감 모드 약한 경계
 * 임계값(16) 아래에 머뭅니다. σ가 이보다 작으면 후광 띠가 진짜
 * 테두리와 붙어 감지 사각형이 부풀 수 있습니다.
 * 정사각 박스 커널은 대각선 방향 후광이 축 방향의 2배까지 커져서
 * 방향 의존성이 없는 가우시안을 씁니다(아래 boxBlur 3회 근사).
 */
function backgroundSigma(w, h) {
  return Math.max(52, Math.min(60, Math.round(Math.min(w, h) * 0.072)));
}

/** 분리형 박스 블러 (슬라이딩 윈도, 가장자리는 끝값 복제) — 반경과 무관하게 O(w·h) */
function boxBlur(gray, w, h, r) {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const n = 2 * r + 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let t = -r; t <= r; t++) sum += gray[row + (t < 0 ? 0 : t >= w ? w - 1 : t)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / n;
      const sub = x - r < 0 ? 0 : x - r;
      const add = x + r + 1 >= w ? w - 1 : x + r + 1;
      sum += gray[row + add] - gray[row + sub];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let t = -r; t <= r; t++) sum += tmp[(t < 0 ? 0 : t >= h ? h - 1 : t) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / n;
      const sub = y - r < 0 ? 0 : y - r;
      const add = y + r + 1 >= h ? h - 1 : y + r + 1;
      sum += tmp[add * w + x] - tmp[sub * w + x];
    }
  }
  return out;
}

/**
 * 조명 평탄화한 새 그레이를 돌려줍니다. 입력은 수정하지 않습니다.
 * @param {Float32Array} gray 감지용 그레이 (0~255)
 * @param {number} w 가로 px
 * @param {number} h 세로 px
 * @param {{sigma?: number, strength?: number}} [opts] 테스트·조정용 (기본값 권장)
 * @returns {Float32Array} 평탄화된 그레이 (0~255를 벗어날 수 있음, 감지 전용)
 */
export function flattenIllumination(gray, w, h, opts = {}) {
  if (!gray || w < 8 || h < 8 || gray.length < w * h) {
    return Float32Array.from(gray || []);
  }
  const sigma = opts.sigma != null ? Math.max(1, Math.round(opts.sigma)) : backgroundSigma(w, h);
  const strength = opts.strength != null ? opts.strength : STRENGTH;

  // 박스 블러 3회 ≈ 가우시안 (반경 σ인 박스 3개의 분산 합 = σ²)
  const bg = boxBlur(boxBlur(boxBlur(gray, w, h, sigma), w, h, sigma), w, h, sigma);

  let mean = 0;
  for (let i = 0; i < w * h; i++) mean += gray[i];
  mean /= w * h;

  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    let correction = mean - bg[i];
    if (correction > MAX_CORRECTION) correction = MAX_CORRECTION;
    else if (correction < -MAX_CORRECTION) correction = -MAX_CORRECTION;
    out[i] = gray[i] + strength * correction;
  }
  return out;
}
