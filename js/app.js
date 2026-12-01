/**
 * 앨범 스캐너 — 앱 로직
 * ① 사진 올리기 → ② 분리·중복 확인 → ③ 앨범별 ZIP 저장
 */
import { analyzePage } from './detect.js';
import { enhanceCanvas, reduceGlare, applyLook, LOOKS, lookName } from './enhance.js';
import { hashCanvas, hashDistance, sigCorrelation } from './hash.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const MAX_PAGE_SIDE = 3600;    // 앨범 페이지 원본 최대 변 (넘는 사진만 줄임)
const MAX_CROP_SIDE = 3200;    // 낱장(크롭) 최대 변
const MAX_PHOTO_SIDE = 3200;   // 저장할 사진 최대 변 — 이보다 작으면 그대로 둔다
const MAX_PHONE_SIDE = 4096;   // ‘폰 사진 정리’에서 받는 원본 최대 변 (아이폰 12MP는 그대로)
const JPEG_Q = 0.95;           // 저장 JPEG 품질 (0.9 → 0.95)
const THUMB_SIDE = 400;
const DUP_PHASH = 12;           // 64비트 중 다른 비트 수
const DUP_DHASH = 8;

const LS_SETTINGS = 'albumscanner.settings.v2';
const LS_SETTINGS_V1 = 'albumscanner.settings.v1';
const LS_HISTORY = 'albumscanner.history.v1';
const LS_ALBUM = 'albumscanner.album.v1';

/* 모드별 기본값 — 실물 앨범은 빛반사·색 보정을 켜고,
 * 폰 사진은 이미 디지털이라 둘 다 꺼서 원본 픽셀을 그대로 둔다. */
const MODE_DEFAULTS = {
  album: { enhance: true, glare: true, dedupe: true, history: true, sensitivity: 'normal', look: 'original' },
  phone: { enhance: false, glare: false, dedupe: true, history: true, sensitivity: 'normal', look: 'original' },
};

const state = {
  mode: 'album',              // 'album'(실물 앨범 스캔) | 'phone'(폰 사진 정리)
  album: '앨범_01',
  screen: 1,
  pages: [],
  photos: [],
  settingsAll: { album: { ...MODE_DEFAULTS.album }, phone: { ...MODE_DEFAULTS.phone } },
  settings: null,             // state.settingsAll[state.mode] 를 가리킴
  history: [],
  busy: false,
  lightboxId: null,
  showBefore: false,
  clearArmed: 0,
};
state.settings = state.settingsAll[state.mode];

let lastZip = null;
let toastTimer = 0;

/* ── 작은 도구들 ───────────────────────────── */
const uid = () => 'id' + Math.random().toString(36).slice(2, 9);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtSize(bytes) {
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + 'KB';
  return (bytes / 1024 / 1024).toFixed(1) + 'MB';
}

function safeName(name) {
  const cleaned = String(name || '').trim().replace(/\s+/g, '_').replace(/[\\/:*?"<>|]/g, '').slice(0, 60);
  return cleaned || '앨범';
}

function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function showProcessing(text, percent = 0, sub = '처음 한 번은 인식 엔진을 준비하느라 조금 걸려요.') {
  $('#processingText').textContent = text;
  $('#processingSub').textContent = sub;
  $('#processingBar').style.width = clamp(percent, 0, 100) + '%';
  $('#processing').classList.add('show');
}
function setProcessing(text, percent) {
  if (text) $('#processingText').textContent = text;
  $('#processingBar').style.width = clamp(percent, 0, 100) + '%';
}
function hideProcessing() { $('#processing').classList.remove('show'); }

/* ── 이미지 유틸 ───────────────────────────── */
function canvasToBlob(canvas, type = 'image/jpeg', quality = JPEG_Q) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('이미지를 저장하지 못했습니다'))), type, quality);
  });
}

function makeThumb(source, maxSide = THUMB_SIDE) {
  const k = Math.min(1, maxSide / Math.max(source.width, source.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(source.width * k));
  c.height = Math.max(1, Math.round(source.height * k));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#efe8dc';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(source, 0, 0, c.width, c.height);
  return c;
}

function downscale(source, maxSide) {
  if (Math.max(source.width, source.height) <= maxSide) return source;
  return makeThumb(source, maxSide);
}

/** 파일 → 캔버스. maxSide 보다 큰 변만 줄이고, 원본 크기·축소율을 함께 돌려준다. */
async function decodeImage(file, maxSide = MAX_PAGE_SIDE) {
  let bitmap = null;
  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    }
  } catch (e) {
    bitmap = null;
  }
  if (!bitmap) {
    bitmap = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('이 사진 형식은 브라우저에서 열 수 없어요 (HEIC 등)')); };
      img.src = url;
    });
  }
  const w0 = bitmap.width, h0 = bitmap.height;
  if (!w0 || !h0) throw new Error('사진 크기를 읽지 못했어요');
  const k = Math.min(1, maxSide / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * k);
  c.height = Math.round(h0 * k);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, c.width, c.height);
  if (bitmap.close) bitmap.close();
  return { canvas: c, srcW: w0, srcH: h0, scale: k };
}

/* ── 설정 저장/복원 (모드별로 따로 기억) ──────── */
function pickSettings(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  ['enhance', 'glare', 'dedupe', 'history'].forEach((k) => {
    if (typeof src[k] === 'boolean') out[k] = src[k];
  });
  if (['normal', 'sensitive', 'strict'].includes(src.sensitivity)) out.sensitivity = src.sensitivity;
  if (typeof src.look === 'string') out.look = src.look;
  return out;
}

function loadSettings() {
  const base = { album: { ...MODE_DEFAULTS.album }, phone: { ...MODE_DEFAULTS.phone } };
  let look = 'original';
  try {
    const stored = JSON.parse(localStorage.getItem(LS_SETTINGS) || 'null');
    if (stored && stored.v === 2) {
      Object.assign(base.album, pickSettings(stored.album));
      Object.assign(base.phone, pickSettings(stored.phone));
      if (typeof stored.look === 'string') look = stored.look;
    } else {
      // 모드 구분이 없던 v1 설정은 '실물 앨범 스캔' 설정으로 이어받는다
      const old = JSON.parse(localStorage.getItem(LS_SETTINGS_V1) || 'null');
      Object.assign(base.album, pickSettings(old));
      if (old && typeof old.look === 'string') look = old.look;
    }
    const album = localStorage.getItem(LS_ALBUM);
    if (album) state.album = album;
    const h = JSON.parse(localStorage.getItem(LS_HISTORY) || '[]');
    if (Array.isArray(h)) state.history = h.filter((e) => e && e.phash && e.dhash);
  } catch (e) { /* 저장소를 못 쓰면 기본값 */ }
  if (!LOOKS.some((l) => l.id === look)) look = 'original';
  base.album.look = look;
  base.phone.look = look;
  state.settingsAll = base;
  state.settings = base[state.mode];
}

function saveSettings() {
  try {
    // 룩 선택은 두 모드가 함께 쓴다
    const other = state.mode === 'album' ? 'phone' : 'album';
    state.settingsAll[state.mode] = state.settings;
    state.settingsAll[other].look = state.settings.look;
    localStorage.setItem(LS_SETTINGS, JSON.stringify({
      v: 2,
      look: state.settings.look,
      album: state.settingsAll.album,
      phone: state.settingsAll.phone,
    }));
    localStorage.setItem(LS_ALBUM, state.album);
  } catch (e) { /* 무시 */ }
}

function saveHistory() {
  try {
    localStorage.setItem(LS_HISTORY, JSON.stringify(state.history.slice(-6000)));
  } catch (e) { /* 용량 초과 시 조용히 넘어감 */ }
}

/* ── 중복 판정 ─────────────────────────────── */
function photoLabel(q, isHistory) {
  const prefix = isHistory ? '이전 앨범 ' : '';
  if (q.mode === 'phone') return `${prefix}${q.albumName} · ${q.pageNo}번 사진`;
  return `${prefix}${q.albumName} · ${q.pageNo}페이지 ${q.idx}번`;
}

function recomputeDuplicates() {
  const pool = [];        // 이 앨범에서 먼저 처리된 사진
  const useDedupe = state.settings.dedupe;

  for (const p of state.photos) {
    p.dup = null;
    if (useDedupe) {
      let best = null;
      const consider = (q, isHistory) => {
        const dist = hashDistance(p, q);
        const corr = sigCorrelation(p.sig, q.sig);
        const near =
          (dist.p <= DUP_PHASH && corr >= 0.65) ||
          (dist.p <= 20 && corr >= 0.82) ||
          (dist.d <= DUP_DHASH && corr >= 0.6);
        if (!near) return;
        const byP = 0.5 * (1 - dist.p / 64) + 0.5 * Math.max(0, corr);
        const byD = 1 - dist.d / 32;
        const score = Math.min(1, Math.max(byP, byD));
        if (!best || score > best.score) best = { score, label: photoLabel(q, isHistory) };
      };
      for (const q of pool) consider(q, false);
      if (state.settings.history) {
        for (const h of state.history) consider(h, true);
      }
      if (best) {
        p.dup = { score: best.score, label: best.label };
        if (!p.userTouched && p.sel) { p.sel = false; p.autoExcluded = true; }
      }
    }
    if (!p.dup && p.autoExcluded && !p.userTouched) { p.sel = true; p.autoExcluded = false; }
    pool.push(p);
  }
}

/* ── 페이지/사진 처리 ──────────────────────── */
async function makePhoto(cropCanvas, page, idx, opts = {}) {
  const maxSide = opts.maxSide || MAX_PHOTO_SIDE;
  const scaled = downscale(cropCanvas, maxSide);
  const w = scaled.width, h = scaled.height;
  if (w < 24 || h < 24) return null;

  const hash = hashCanvas(scaled);
  const touching = !!(state.settings.glare || state.settings.enhance);
  const origBlob = touching ? await canvasToBlob(scaled, 'image/jpeg', JPEG_Q) : null;

  // ① 빛 반사(글레어) 완화 → ② 낡은 사진 색 복원 → 이 캔버스가 '기본 사진'이 된다.
  //    (룩은 ZIP을 만들 때 이 기본 사진 위에 입힌다)
  let work = scaled;
  if (state.settings.glare) work = reduceGlare(work);
  if (state.settings.enhance) work = enhanceCanvas(work);

  // 한 번도 손대지 않는 폰 사진은 원본 파일 바이트를 그대로 쓴다(재압축 0회).
  // 그 밖의 경우엔 JPEG 95% 로 저장한다.
  let blob;
  let passthrough = false;
  if (opts.passthrough) { blob = opts.passthrough; passthrough = true; }
  else blob = await canvasToBlob(work, 'image/jpeg', JPEG_Q);
  const thumbBlob = await canvasToBlob(makeThumb(work), 'image/jpeg', 0.82);

  const photo = {
    id: uid(),
    mode: state.mode,
    albumName: state.album,
    pageNo: page.no,
    idx,
    w, h,
    blob,
    blobOrig: origBlob,
    url: URL.createObjectURL(blob),
    urlOrig: origBlob ? URL.createObjectURL(origBlob) : null,
    thumbUrl: URL.createObjectURL(thumbBlob),
    phash: hash.phash,
    dhash: hash.dhash,
    sig: hash.sig,
    bytes: blob.size,
    quality: passthrough ? 'original' : 'jpeg95',
    sourceName: opts.sourceName || '',
    sel: true,
    userTouched: false,
    autoExcluded: false,
    dup: null,
  };
  return photo;
}

async function processFile(file, orderInfo) {
  const { canvas } = await decodeImage(file, MAX_PAGE_SIDE);
  const pageNo = state.pages.length + 1;
  const page = {
    id: uid(),
    no: pageNo,
    file,
    thumbUrl: null,
    photos: [],
    fallback: false,
    phone: false,
  };
  try {
    const analysis = await analyzePage(canvas, { sensitivity: state.settings.sensitivity });
    try {
      page.thumbUrl = URL.createObjectURL(await canvasToBlob(makeThumb(canvas, 560), 'image/jpeg', 0.84));
      const quads = analysis.quads;
      if (!quads.length) page.fallback = true;
      const crops = quads.length
        ? quads.map((q) => analysis.crop(q, MAX_CROP_SIDE))
        : [analysis.fullCrop(MAX_CROP_SIDE)];
      for (let i = 0; i < crops.length; i++) {
        const crop = crops[i];
        if (!crop) continue;
        if (orderInfo) orderInfo.setProcessing(
          `${pageNo}페이지 · 사진 ${analysis.quads.length || 1}장으로 나누는 중`,
          orderInfo.percent + (100 / orderInfo.total) * 0.5
        );
        const photo = await makePhoto(crop, page, page.photos.length + 1);
        if (photo) page.photos.push(photo);
        crop.width = 0; crop.height = 0;
      }
    } finally {
      analysis.dispose();
    }
  } finally {
    canvas.width = 0; canvas.height = 0;
  }
  return page.photos.length ? page : null;
}

/** '폰 사진 정리' — 이미 낱장인 사진을 자르기 없이 그대로 항목으로 등록한다. */
async function processPhoneFile(file) {
  const { canvas, scale } = await decodeImage(file, MAX_PHONE_SIDE);
  const page = {
    id: uid(),
    no: state.pages.length + 1,
    file,
    thumbUrl: null,
    photos: [],
    fallback: false,
    phone: true,
  };
  try {
    const nativeJpeg = /^image\/jpe?g$/i.test(file.type || '') || /\.jpe?g$/i.test(file.name || '');
    // 자를 것도 보정할 것도 없으면 원본 파일을 그대로 쓴다(해상도·화질 손실 0)
    const keepBytes = nativeJpeg && scale === 1 && !state.settings.glare && !state.settings.enhance;
    page.thumbUrl = URL.createObjectURL(await canvasToBlob(makeThumb(canvas, 560), 'image/jpeg', 0.84));
    const photo = await makePhoto(canvas, page, 1, {
      maxSide: MAX_PHONE_SIDE,
      passthrough: keepBytes ? file : null,
      sourceName: file.name || '',
    });
    if (photo) page.photos.push(photo);
  } finally {
    canvas.width = 0; canvas.height = 0;
  }
  return page.photos.length ? page : null;
}

async function handleFiles(fileList) {
  if (state.busy) return;
  const files = Array.from(fileList || []).filter(
    (f) => f && (f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp|bmp)$/i.test(f.name || ''))
  );
  if (!files.length) { toast('사진 파일이 아니에요'); return; }

  const phone = state.mode === 'phone';
  state.busy = true;
  const failed = [];
  showProcessing(phone ? '사진을 불러오는 중…' : '페이지를 살펴보는 중…', 3, '사진은 이 기기 안에서만 처리돼요.');

  for (let i = 0; i < files.length; i++) {
    const percent = (i / files.length) * 100;
    setProcessing(
      `${i + 1}/${files.length} · ${phone ? '사진을 불러오는 중' : '페이지를 살펴보는 중'}`,
      percent
    );
    try {
      const page = phone
        ? await processPhoneFile(files[i])
        : await processFile(files[i], { setProcessing, percent, total: files.length });
      if (!page) { failed.push(files[i].name); continue; }
      state.pages.push(page);
      state.photos.push(...page.photos);
      renderPages();
    } catch (e) {
      console.error(e);
      failed.push(files[i].name);
    }
  }

  recomputeDuplicates();
  state.busy = false;
  hideProcessing();
  renderPages();
  renderReview();

  const found = state.photos.length;
  const dup = state.photos.filter((p) => p.dup).length;
  if (failed.length) {
    toast(`${failed.length}장을 읽지 못했어요 (${failed.slice(0, 2).join(', ')})`, 3500);
  } else {
    toast(
      phone
        ? `사진 ${found}장을 불러왔어요${dup ? ` · 중복 의심 ${dup}장` : ''}`
        : `사진 ${found}장을 찾았어요${dup ? ` · 중복 의심 ${dup}장` : ''}`,
      2600
    );
  }
}

/* ── 화면 ─────────────────────────────────── */
function setScreen(n) {
  if ((n === 2 || n === 3) && !state.photos.length) n = 1;
  state.screen = n;
  $$('.screen').forEach((s) => s.classList.toggle('is-active', s.id === `screen-${n}`));
  $$('.step').forEach((b) => {
    if (b.dataset.goto === String(n)) b.setAttribute('aria-current', 'step');
    else b.removeAttribute('aria-current');
  });
  $('#dock1').hidden = n !== 1;
  $('#dock2').hidden = n !== 2;
  if (n === 2) renderReview();
  if (n === 3) renderSave();
  window.scrollTo(0, 0);
}

function updateSettingsState() {
  const bits = [];
  if (state.mode === 'phone') {
    bits.push(state.settings.glare ? '빛반사 완화' : '원본 화질');
    if (state.settings.enhance) bits.push('색 보정');
    bits.push(state.settings.dedupe ? '중복 검사' : '중복 검사 없음');
  } else {
    bits.push(state.settings.glare ? '빛반사 완화' : '빛반사 끔');
    bits.push(state.settings.enhance ? '색 보정' : '보정 없음');
    bits.push(state.settings.dedupe ? '중복 검사' : '중복 검사 없음');
    const label = { normal: '보통', sensitive: '민감', strict: '적게' }[state.settings.sensitivity] || '보통';
    bits.push(`감도 ${label}`);
  }
  $('#settingsState').textContent = bits.join(' · ');
}

const isPhoneMode = () => state.mode === 'phone';

function pageTitle(page) {
  return isPhoneMode() ? `${page.no}번 사진` : `${page.no}페이지`;
}
function photoAlt(p) {
  return isPhoneMode() ? `${p.pageNo}번 사진` : `${p.pageNo}페이지 ${p.idx}번 사진`;
}
function photoKey(p) {
  return isPhoneMode() ? `${p.pageNo}` : `${p.pageNo}-${p.idx}`;
}

function renderPages() {
  const sec = $('#pagesSection');
  sec.hidden = state.pages.length === 0;
  $('#pageCount').textContent = state.pages.length;
  const photoCount = state.photos.length;
  const dupCount = state.photos.filter((p) => p.dup).length;
  const fallbackPages = state.pages.filter((p) => p.fallback).length;
  if (isPhoneMode()) {
    $('#pagesHint').textContent = `사진 ${state.pages.length}장` + (dupCount ? ` · 중복 의심 ${dupCount}장` : '');
  } else {
    $('#pagesHint').textContent = `페이지 ${state.pages.length}장 → 사진 ${photoCount}장` +
      (fallbackPages ? ` · 사진을 못 찾은 ${fallbackPages}장은 페이지 전체를 한 장으로 담았어요` : '');
  }
  $('#pageList').innerHTML = state.pages.map((p) => {
    const first = p.photos[0];
    const meta = isPhoneMode()
      ? (first ? `${first.w}×${first.h}` : '—')
      : `사진 ${p.photos.length}장`;
    return `
    <article class="page-card" data-page="${p.id}">
      <img class="pc-img" src="${p.thumbUrl}" alt="${pageTitle(p)} 미리보기" loading="lazy">
      ${p.fallback && !isPhoneMode() ? '<span class="pc-flag">한 장 처리</span>' : ''}
      <button class="pc-del" data-act="del" data-page="${p.id}" aria-label="${pageTitle(p)} 지우기">✕</button>
      <div class="pc-body">
        <p class="pc-title">${pageTitle(p)}</p>
        <p class="pc-meta">${meta}</p>
      </div>
    </article>`;
  }).join('');
  $('#toReview').disabled = state.photos.length === 0;
  updateSettingsState();
}

function cardHtml(p) {
  const on = p.sel;
  return `<article class="photo-card ${on ? 'is-on' : 'is-off'} ${p.dup ? 'is-dup' : ''}" data-photo="${p.id}">
    <div class="thumb-wrap">
      <img src="${p.thumbUrl}" alt="${photoAlt(p)}" loading="lazy">
      <span class="check" aria-hidden="true">✓</span>
      ${p.dup ? `<span class="badge-dup" title="비슷한 사진: ${esc(p.dup.label)}">중복 의심 ${Math.round(p.dup.score * 100)}%</span>` : ''}
      <button class="btn-expand" data-act="view" data-photo="${p.id}" aria-label="${photoAlt(p)} 크게 보기">⤢</button>
      <input type="checkbox" ${on ? 'checked' : ''} aria-label="${photoAlt(p)} 담기">
    </div>
    <div class="photo-meta"><b>${photoKey(p)}</b><span>${p.w}×${p.h}</span></div>
  </article>`;
}

function renderReview() {
  const total = state.photos.length;
  const sel = state.photos.filter((p) => p.sel).length;
  const dup = state.photos.filter((p) => p.dup).length;
  $('#reviewSummary').textContent = total
    ? `사진 ${total}장 중 ${sel}장 담음 · 중복 의심 ${dup}장`
    : '아직 사진이 없어요';

  if (isPhoneMode()) {
    $('#reviewList').innerHTML = state.photos.length
      ? `<section class="page-block">
          <div class="page-block-head">
            <p class="pb-title">올린 사진 <span>${state.photos.length}장</span></p>
          </div>
          <div class="photo-grid">${state.photos.map(cardHtml).join('')}</div>
        </section>`
      : '<p class="empty">아직 사진이 없어요. 1단계에서 폰 사진을 골라 주세요.</p>';
    return;
  }

  $('#reviewList').innerHTML = state.pages.map((page) => `
    <section class="page-block">
      <div class="page-block-head">
        <p class="pb-title">${page.no}페이지 <span>사진 ${page.photos.length}장${page.fallback ? ' · 한 장 처리' : ''}</span></p>
        <div class="pb-actions">
          <button class="mini-btn" data-act="reanalyze" data-page="${page.id}">다시 감지</button>
          <button class="mini-btn" data-act="single" data-page="${page.id}">한 장으로</button>
        </div>
      </div>
      <div class="photo-grid">${page.photos.map(cardHtml).join('')}</div>
    </section>`).join('') || '<p class="empty">아직 사진이 없어요. 1단계에서 앨범 페이지를 올려 주세요.</p>';
}

/* ── 카메라·필름 룩 미리보기 ───────────────── */
const lookCache = { key: '', base: null, photoId: null, thumbs: new Map(), big: new Map(), beforeUrl: '', token: 0 };

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('미리보기 이미지를 열지 못했어요'));
    img.src = url;
  });
}

function fitCanvas(source, maxSide) {
  const k = Math.min(1, maxSide / Math.max(source.width, source.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(source.width * k));
  c.height = Math.max(1, Math.round(source.height * k));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, c.width, c.height);
  return c;
}

async function canvasToUrl(canvas, type = 'image/jpeg', quality = 0.86) {
  return URL.createObjectURL(await canvasToBlob(canvas, type, quality));
}

function revokeLookCache() {
  lookCache.thumbs.forEach((u) => URL.revokeObjectURL(u));
  lookCache.big.forEach((u) => URL.revokeObjectURL(u));
  lookCache.thumbs.clear();
  lookCache.big.clear();
  lookCache.base = null;
  lookCache.key = '';
  lookCache.beforeUrl = '';
}

function renderLookCards() {
  if ($('#lookCount')) $('#lookCount').textContent = `${LOOKS.length}종`;
  $('#lookGrid').innerHTML = LOOKS.map((l) => {
    const on = state.settings.look === l.id;
    return `<button class="look-card ${on ? 'is-on' : ''}" data-look="${l.id}" role="radio" aria-checked="${on}" title="${esc(l.name)}">
      <span class="look-thumb" style="--chip:${l.chip}">
        <img src="${lookCache.thumbs.get(l.id) || ''}" alt="">
        <em class="look-era">${esc(l.era || '')}</em>
      </span>
      <span class="look-name">${esc(l.title || l.name)}</span>
      <span class="look-sub">${esc(isPhoneMode() && l.id === 'original' ? '원본 사진 그대로' : (l.meta || l.sub))}</span>
    </button>`;
  }).join('');
}

function lookShort(id) {
  const l = LOOKS.find((x) => x.id === id);
  return l ? (l.short || l.name) : lookName(id);
}

function paintLook() {
  const id = state.settings.look;
  $('#lookAfterTag').textContent = `적용 후 · ${lookShort(id)}`;
  if ($('#sumLook')) $('#sumLook').textContent = lookName(id);
  if ($('#sumQuality')) $('#sumQuality').textContent = qualityLabel();
  $('#lookBefore').src = lookCache.beforeUrl || '';
  const big = lookCache.big.get(id);
  $('#lookAfter').src = big || lookCache.beforeUrl || '';
  $$('.look-card').forEach((c) => {
    const on = c.dataset.look === id;
    c.classList.toggle('is-on', on);
    c.setAttribute('aria-checked', String(on));
  });
  const note = id === 'original'
    ? (isPhoneMode()
      ? '룩을 입히지 않고 원본 사진 그대로 담습니다.'
      : '룩을 입히지 않고 자르기 · 빛반사 완화만 합니다.')
    : `'${lookName(id)}' 룩이 ZIP 안의 사진 ${state.photos.filter((p) => p.sel).length}장 모두에 적용됩니다.`;
  $('#lookNote').textContent = note;
}

async function ensureLookBig(id) {
  if (!lookCache.base) return null;
  if (lookCache.big.has(id)) return lookCache.big.get(id);
  const url = await canvasToUrl(applyLook(lookCache.base, id), 'image/jpeg', 0.9);
  lookCache.big.set(id, url);
  return url;
}

async function buildLookPreview() {
  const sec = $('#lookSection');
  const rep = state.photos.find((p) => p.sel) || state.photos[0];
  if (!rep) { sec.hidden = true; return; }
  sec.hidden = false;

  const key = [rep.id, rep.bytes, state.settings.glare, state.settings.enhance].join('|');
  if (lookCache.key === key && lookCache.base) { paintLook(); return; }
  if (lookCache.key !== key) revokeLookCache();
  lookCache.key = key;
  lookCache.photoId = rep.id;
  lookCache.beforeUrl = rep.url;

  const token = ++lookCache.token;
  let img;
  try { img = await loadImage(rep.url); } catch (e) { sec.hidden = true; return; }
  if (token !== lookCache.token) { return; }
  const base = fitCanvas(img, 680);
  lookCache.base = base;
  $('#lookCompare').style.aspectRatio = `${base.width} / ${base.height}`;

  for (const l of LOOKS) {
    if (token !== lookCache.token) return;
    const small = fitCanvas(applyLook(base, l.id), 210);
    const url = await canvasToUrl(small, 'image/jpeg', 0.82);
    small.width = 0; small.height = 0;
    lookCache.thumbs.set(l.id, url);
    renderLookCards();
  }
  const big = await ensureLookBig(state.settings.look);
  if (token !== lookCache.token) return;
  if (big) $('#lookAfter').src = big;
  paintLook();
}

function setLook(id) {
  if (!LOOKS.some((l) => l.id === id)) return;
  if (state.settings.look === id) return;
  state.settings.look = id;
  saveSettings();
  if (lastZip) { lastZip = null; $('#shareZip').hidden = true; }
  paintLook();
  ensureLookBig(id).then((url) => {
    if (url && state.settings.look === id) $('#lookAfter').src = url;
  }).catch(() => {});
}

function qualityLabel() {
  const sel = state.photos.filter((p) => p.sel);
  if (!sel.length) return '—';
  if (state.settings.look === 'original' && sel.every((p) => p.quality === 'original')) return '원본 파일 그대로';
  return `원본 해상도 · JPEG ${Math.round(JPEG_Q * 100)}%`;
}

function renderSave() {
  const sel = state.photos.filter((p) => p.sel);
  const excluded = state.photos.length - sel.length;
  const dup = state.photos.filter((p) => p.dup).length;
  const bytes = sel.reduce((s, p) => s + p.bytes, 0);
  const name = safeName(state.album);

  $('#sumAlbum').textContent = name;
  $('#sumCount').textContent = `${sel.length}장`;
  $('#sumExcluded').textContent = `${excluded}장`;
  $('#sumDup').textContent = `${dup}장`;
  $('#sumSize').textContent = sel.length ? `약 ${fmtSize(bytes)}` : '—';
  $('#treeTitle').textContent = `${name}.zip`;
  $('#downloadZip').disabled = sel.length === 0;
  $('#shareZip').hidden = !(canShareFile() && lastZip);
  if ($('#sumQuality')) {
    $('#sumQuality').textContent = qualityLabel();
  }

  const lines = [`${name}/`];
  const max = 8;
  sel.slice(0, max).forEach((p, i) => lines.push(`  ${String(i + 1).padStart(3, '0')}.jpg`));
  if (sel.length > max) lines.push(`  … 외 ${sel.length - max}장`);
  lines.push(`${name}_목록.csv`);
  $('#treeView').textContent = lines.join('\n');
  $('#sumLook').textContent = lookName(state.settings.look);
  renderLookCards();
  buildLookPreview();
}

/* ── 페이지 조작 ───────────────────────────── */
function findPage(id) { return state.pages.find((p) => p.id === id); }
function findPhoto(id) { return state.photos.find((p) => p.id === id); }

function revokePhoto(p) {
  [p.url, p.urlOrig, p.thumbUrl].forEach((u) => { if (u) URL.revokeObjectURL(u); });
}

function removePage(pageId) {
  const idx = state.pages.findIndex((p) => p.id === pageId);
  if (idx < 0) return;
  const [page] = state.pages.splice(idx, 1);
  state.photos = state.photos.filter((p) => p.pageNo !== page.no);
  page.photos.forEach(revokePhoto);
  if (page.thumbUrl) URL.revokeObjectURL(page.thumbUrl);
  state.pages.forEach((p, i) => { p.no = i + 1; });
  state.photos.forEach((p) => { p.pageNo = (state.pages.find((pg) => pg.photos.includes(p)) || {}).no || p.pageNo; });
  recomputeDuplicates();
  renderPages();
  renderReview();
}

async function reanalyzePage(pageId, single) {
  if (state.busy) return;
  const page = findPage(pageId);
  if (!page || !page.file || page.phone) return;   // 폰 사진 모드는 자를 것이 없다
  state.busy = true;
  showProcessing(single ? '페이지 전체를 한 장으로 담는 중…' : '이 페이지를 다시 살펴보는 중…', 8);
  try {
    const canvas = (await decodeImage(page.file, page.phone ? MAX_PHONE_SIDE : MAX_PAGE_SIDE)).canvas;
    try {
      let crops = [];
      if (single) {
        page.fallback = true;
        crops = [makeThumb(canvas, MAX_CROP_SIDE)];
      } else {
        // 감도 세 가지를 모두 시도해 사진을 가장 많이 찾은 결과를 쓴다
        let best = null;
        for (const sens of ['normal', 'sensitive', 'strict']) {
          const analysis = analyzePage(canvas, { sensitivity: sens });
          const qs = analysis.quads;
          if (!best || qs.length > best.quads.length) {
            if (best) best.analysis.dispose();
            best = { analysis, quads: qs, sens };
          } else {
            analysis.dispose();
          }
        }
        try {
          page.fallback = !best.quads.length;
          crops = best.quads.length
            ? best.quads.map((q) => best.analysis.crop(q, MAX_CROP_SIDE))
            : [best.analysis.fullCrop(MAX_CROP_SIDE)];
        } finally {
          best.analysis.dispose();
        }
      }

      // 기존 사진 정리
      const old = page.photos;
      page.photos = [];
      state.photos = state.photos.filter((p) => !old.includes(p));
      old.forEach(revokePhoto);

      for (const crop of crops) {
        if (!crop) continue;
        const photo = await makePhoto(crop, page, page.photos.length + 1);
        if (photo) page.photos.push(photo);
        crop.width = 0; crop.height = 0;
      }
      state.photos.push(...page.photos);
      state.photos.sort((a, b) => (a.pageNo - b.pageNo) || (a.idx - b.idx));
      recomputeDuplicates();
      renderPages();
      renderReview();
      toast(`이 페이지에서 사진 ${page.photos.length}장을 찾았어요`);
    } finally {
      canvas.width = 0; canvas.height = 0;
    }
  } catch (e) {
    console.error(e);
    toast('다시 감지하지 못했어요');
  } finally {
    state.busy = false;
    hideProcessing();
  }
}

/* ── ZIP ──────────────────────────────────── */
function canShareFile() {
  try {
    return !!(navigator.canShare && navigator.share);
  } catch (e) { return false; }
}

async function blobToCanvas(blob) {
  let bmp = null;
  try { bmp = await createImageBitmap(blob); } catch (e) { bmp = null; }
  if (!bmp) {
    const url = URL.createObjectURL(blob);
    const img = await loadImage(url);
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    c.getContext('2d').drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    return c;
  }
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  if (bmp.close) bmp.close();
  return c;
}

const csvCell = (v) => {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function buildZip() {
  const sel = state.photos.filter((p) => p.sel);
  const name = safeName(state.album);
  const look = state.settings.look;
  const phone = isPhoneMode();
  const zip = new JSZip();
  const folder = zip.folder(name);
  const rows = [['번호', '파일명', phone ? '원본 사진' : '원본 페이지', '크기(px)', '중복 의심', '저장 화질', '적용 룩'].join(',')];
  for (let i = 0; i < sel.length; i++) {
    const p = sel[i];
    const fn = String(i + 1).padStart(3, '0') + '.jpg';
    let blob = p.blob;
    if (look !== 'original') {
      setProcessing(`'${lookName(look)}' 룩 입히는 중… ${i + 1}/${sel.length}`, (i / Math.max(1, sel.length)) * 88);
      const base = await blobToCanvas(p.blob);
      const graded = applyLook(base, look);
      blob = await canvasToBlob(graded, 'image/jpeg', JPEG_Q);
      base.width = 0; base.height = 0;
      graded.width = 0; graded.height = 0;
    }
    folder.file(fn, blob);
    rows.push([
      i + 1,
      fn,
      csvCell(phone ? `${p.pageNo}번` : `${p.pageNo}페이지`),
      `${p.w}x${p.h}`,
      p.dup ? `의심 ${Math.round(p.dup.score * 100)}%` : '',
      look !== 'original' || p.quality !== 'original' ? `JPEG ${Math.round(JPEG_Q * 100)}%` : '원본 파일 그대로',
      csvCell(lookName(look)),
    ].join(','));
  }
  zip.file(`${name}_목록.csv`, '\ufeff' + rows.join('\r\n'));
  return zip.generateAsync({ type: 'blob', compression: 'STORE' }, (m) => {
    setProcessing(`ZIP 만드는 중… ${Math.round(m.percent)}%`, m.percent);
  }).then((blob) => ({ blob, name }));
}

async function downloadZip() {
  if (state.busy) return;
  const sel = state.photos.filter((p) => p.sel);
  if (!sel.length) { toast('담을 사진이 없어요. 2단계에서 사진을 선택해 주세요.'); return; }
  state.busy = true;
  showProcessing('ZIP 만드는 중…', 4, `${sel.length}장을 앨범 폴더에 담고 있어요.`);
  try {
    const { blob, name } = await buildZip();
    const file = new File([blob], `${name}.zip`, { type: 'application/zip' });
    lastZip = file;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.zip`;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    $('#shareZip').hidden = !canShareFile();
    $('#nextAlbum').hidden = false;
    $('#saveHint').textContent =
      `'${name}.zip' (${fmtSize(blob.size)}) 을(를) 만들었어요. ` +
      (state.settings.look === 'original' ? '원본 화질 그대로. ' : `룩 '${lookName(state.settings.look)}' 적용. `) +
      '아이폰 \'파일\' 앱이나 PC 다운로드 폴더에서 USB로 옮겨 주세요.';
    toast('ZIP 파일을 만들었어요');
  } catch (e) {
    console.error(e);
    toast('ZIP을 만들지 못했어요. 사진 수를 줄여 다시 시도해 주세요.', 3200);
  } finally {
    state.busy = false;
    hideProcessing();
  }
}

async function shareZip() {
  if (!lastZip) return;
  try {
    const data = { files: [lastZip], title: safeName(state.album), text: '앨범 스캐너로 정리한 사진' };
    if (navigator.canShare && navigator.canShare({ files: [lastZip] })) await navigator.share(data);
  } catch (e) { /* 사용자가 취소 */ }
}

/* ── 다음 앨범 ─────────────────────────────── */
function nextAlbumName(name) {
  const m = String(name).match(/(\d+)/);
  if (!m) return `${name}_02`;
  const digits = m[1];
  const next = String(parseInt(digits, 10) + 1).padStart(digits.length, '0');
  return name.slice(0, m.index) + next + name.slice(m.index + digits.length);
}

function finishAlbum() {
  // 이번 앨범 지문을 기록 → 다음 앨범 사진과 겹치면 알려 줌
  const entries = state.photos.map((p) => ({
    phash: p.phash, dhash: p.dhash, sig: p.sig, mode: p.mode,
    albumName: p.albumName, pageNo: p.pageNo, idx: p.idx,
  }));
  state.history = state.history.concat(entries).slice(-6000);
  saveHistory();

  state.pages.forEach((pg) => {
    if (pg.thumbUrl) URL.revokeObjectURL(pg.thumbUrl);
    pg.photos.forEach(revokePhoto);
  });
  state.pages = [];
  state.photos = [];
  lastZip = null;
  revokeLookCache();
  renderLookCards();
  state.album = nextAlbumName(state.album);
  saveSettings();
  $('#albumName').value = state.album;
  $('#nextAlbum').hidden = true;
  $('#shareZip').hidden = true;
  $('#saveHint').textContent = '내려받은 ZIP은 아이폰 파일 앱이나 PC 다운로드 폴더에 있어요. 다음 앨범 이름을 확인하고 사진을 올려 주세요.';
  renderPages();
  renderReview();
  setScreen(1);
  toast(`다음은 '${state.album}' 차례예요`, 2800);
}

/* ── 라이트박스 ────────────────────────────── */
function openLightbox(id) {
  const p = findPhoto(id);
  if (!p) return;
  state.lightboxId = id;
  state.showBefore = false;
  $('#lightboxTitle').textContent = `${photoAlt(p)} · ${p.w}×${p.h}`;
  $('#lightboxImg').src = p.url;
  $('#lightboxDup').textContent = p.dup ? `중복 의심 ${Math.round(p.dup.score * 100)}% · ${p.dup.label}` : '';  $('#toggleBefore').hidden = !p.urlOrig;
  $('#toggleBefore').textContent = '보정 전 보기';
  $('#lightbox').classList.add('open');
  document.body.style.overflow = 'hidden';
}

function closeLightbox() {
  $('#lightbox').classList.remove('open');
  document.body.style.overflow = '';
  state.lightboxId = null;
}

function toggleBeforeAfter() {
  const p = findPhoto(state.lightboxId);
  if (!p || !p.urlOrig) return;
  state.showBefore = !state.showBefore;
  $('#lightboxImg').src = state.showBefore ? p.urlOrig : p.url;
  $('#toggleBefore').textContent = state.showBefore ? '보정 후 보기' : '보정 전 보기';
}

/* ── 모드 (실물 앨범 스캔 / 폰 사진 정리) ────── */
function applyMode() {
  const phone = isPhoneMode();
  $$('.mode-btn').forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-selected', String(on));
  });

  // 히어로 문구
  $('#heroTitle').innerHTML = phone
    ? '폰 사진을 고르면<br><em>중복만 걸러</em> ZIP으로 묶어 드려요'
    : '앨범 한 장을 찍으면<br>사진을 <em>낱장으로</em> 나눠 드려요';
  $('#heroSub').textContent = phone
    ? '이미 찍혀 있는 폰 사진에서 비슷한 사진을 골라내고, 원하는 룩을 입혀 PC·USB용 ZIP으로 묶습니다. 자르기·분리 단계는 없어요.'
    : '한 페이지에 붙은 사진 1~4장을 자동으로 찾아 반듯하게 자르고, 중복은 걸러 냅니다.';

  // 올리기 버튼 — 폰 모드에서는 사진첩이 기본
  $('#btnCamera').hidden = phone;
  $('#btnLibrary').classList.toggle('primary', phone);
  $('#libTitle').textContent = phone ? '폰 사진 고르기' : '사진첩에서 고르기';
  $('#libSub').textContent = phone ? '여러 장 한 번에 · 자르기 없음' : '여러 장 한 번에';
  $('#albumLabel').textContent = phone ? '저장 폴더 이름' : '앨범 이름';
  $('#qualityNote').textContent = phone
    ? '📐 폰 사진은 원본 해상도 그대로 담고, 보정을 꺼 두면 파일을 다시 압축하지도 않아요.'
    : '📐 사진은 원본 해상도 그대로, JPEG 95% 고화질로 저장돼요.';
  $('#noticeText').textContent = phone
    ? '사진은 브라우저 안에서만 처리되고 어디에도 업로드되지 않아요. 원본 사진은 폰에서 지우지 않으니, ZIP으로 받은 뒤 확인하고 정리하세요.'
    : '사진은 브라우저 안에서만 처리되고 어디에도 업로드되지 않아요. 탭을 닫으면 작업 중인 목록이 사라지니, 한 앨범씩 ZIP으로 저장해 주세요.';

  // 옵션
  $('#sensitivityRow').hidden = phone;
  $('#glareHint').textContent = phone
    ? '사진을 다시 찍어 반사가 있을 때만 켜세요'
    : '비닐·실내등 때문에 하얗게 뜬 부분을 눌러 줍니다';
  $('#enhanceHint').textContent = phone
    ? '색이 바랜 사진을 살립니다 (끄면 원본 픽셀 유지)'
    : '누런 톤·저대비를 자연스럽게 살립니다';
  $('#optGlare').checked = !!state.settings.glare;
  $('#optEnhance').checked = !!state.settings.enhance;
  $('#optDedupe').checked = !!state.settings.dedupe;
  $('#optHistory').checked = !!state.settings.history;
  $('#optSensitivity').value = state.settings.sensitivity;

  // 단계·화면 문구
  $('#step2Label').textContent = phone ? '중복 확인' : '분리·중복 확인';
  $('#pagesTitle').textContent = phone ? '올린 사진' : '올린 페이지';
  $('#h2').textContent = phone ? '중복 사진 확인' : '분리 결과 확인';
  $('#toReview').textContent = phone ? '중복 확인하기' : '분리 결과 확인';
  $('#lookTip').textContent = phone
    ? '‘색 보정’을 끄면 폰 사진 원본 픽셀 그대로 저장돼요. 룩을 고르면 그 사진에만 발색이 입혀집니다.'
    : "'색 보정' 옵션을 켜 두면 원본 그대로에도 옛 사진 색 복원이 함께 들어갑니다.";

  updateSettingsState();
  renderPages();
  renderReview();
  if (state.screen === 3) renderSave();
}

function setMode(mode) {
  if (mode !== 'album' && mode !== 'phone') return;
  if (mode === state.mode) return;
  if (state.photos.length) {
    toast('올린 사진이 있어요. 모드를 바꾸려면 ‘전부 지우기’를 먼저 눌러 주세요.', 3200);
    return;
  }
  state.settingsAll[state.mode] = state.settings;   // 지금 모드 설정 보관
  state.mode = mode;
  state.settings = state.settingsAll[mode];         // 새 모드 설정으로 교체
  applyMode();
  saveSettings();
  window.scrollTo(0, 0);
  toast(mode === 'phone'
    ? '폰 사진 정리 — 자르기 없이 중복만 걸러 ZIP으로 묶어요'
    : '실물 앨범 스캔 — 페이지에서 사진을 찾아 낱장으로 나눠요', 2800);
}

/* ── 이벤트 연결 ───────────────────────────── */
function bind() {
  $$('.mode-btn').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('#btnCamera').addEventListener('click', () => $('#fileCamera').click());
  $('#btnLibrary').addEventListener('click', () => $('#fileLibrary').click());

  ['#fileCamera', '#fileLibrary'].forEach((sel) => {
    $(sel).addEventListener('change', (e) => {
      const files = e.target.files;
      const copy = files ? Array.from(files) : [];
      e.target.value = '';
      if (copy.length) handleFiles(copy);
    });
  });

  $('#albumName').addEventListener('input', (e) => {
    state.album = e.target.value || '앨범_01';
    state.photos.forEach((p) => { p.albumName = state.album; });
    saveSettings();
    if (state.screen === 3) renderSave();
  });

  const bindSwitch = (sel, key) => {
    const el = $(sel);
    el.checked = !!state.settings[key];
    el.addEventListener('change', () => {
      state.settings[key] = el.checked;
      saveSettings();
      updateSettingsState();
      if (key === 'dedupe') { recomputeDuplicates(); renderReview(); }
      if ((key === 'enhance' || key === 'glare') && state.photos.length) {
        toast('보정 설정은 새로 올리는 페이지부터 적용돼요');
      }
      if (state.screen === 2) renderReview();
      if (state.screen === 3) { revokeLookCache(); buildLookPreview(); }
    });
  };
  bindSwitch('#optGlare', 'glare');
  bindSwitch('#optEnhance', 'enhance');
  bindSwitch('#optDedupe', 'dedupe');
  bindSwitch('#optHistory', 'history');

  $('#optSensitivity').value = state.settings.sensitivity;
  $('#optSensitivity').addEventListener('change', (e) => {
    state.settings.sensitivity = e.target.value;
    saveSettings();
    updateSettingsState();
  });

  $('#clearAll').addEventListener('click', () => {
    const btn = $('#clearAll');
    if (Date.now() - state.clearArmed < 3000) {
      state.clearArmed = 0;
      state.pages.forEach((pg) => { if (pg.thumbUrl) URL.revokeObjectURL(pg.thumbUrl); pg.photos.forEach(revokePhoto); });
      state.pages = [];
      state.photos = [];
      lastZip = null;
      revokeLookCache();
      btn.textContent = '전부 지우기';
      renderPages(); renderReview();
      toast('목록을 비웠어요');
      return;
    }
    state.clearArmed = Date.now();
    btn.textContent = '한 번 더 누르면 지워져요';
    setTimeout(() => { if (Date.now() - state.clearArmed >= 2900) btn.textContent = '전부 지우기'; }, 3100);
  });

  $('#pageList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act="del"]');
    if (!btn) return;
    removePage(btn.dataset.page);
  });

  $('#toReview').addEventListener('click', () => setScreen(2));
  $('#backToStart').addEventListener('click', () => setScreen(1));
  $('#toSave').addEventListener('click', () => { setScreen(3); });
  $$('.step').forEach((b) => b.addEventListener('click', () => {
    const n = Number(b.dataset.goto);
    if (n === 1) return setScreen(1);
    if (n === 2 && state.photos.length) return setScreen(2);
    if (n === 3 && state.photos.length) return setScreen(3);
    toast('먼저 사진을 올려 주세요');
  }));

  $('#selectAll').addEventListener('click', () => {
    state.photos.forEach((p) => { p.sel = true; p.userTouched = true; });
    renderReview();
  });
  $('#selectNone').addEventListener('click', () => {
    state.photos.forEach((p) => { p.sel = false; p.userTouched = true; });
    renderReview();
  });
  $('#unselectDup').addEventListener('click', () => {
    state.photos.forEach((p) => { p.sel = !p.dup; p.userTouched = true; });
    renderReview();
  });

  $('#reviewList').addEventListener('click', (e) => {
    const view = e.target.closest('[data-act="view"]');
    if (view) { openLightbox(view.dataset.photo); return; }
    const re = e.target.closest('[data-act="reanalyze"]');
    if (re) { reanalyzePage(re.dataset.page, false); return; }
    const single = e.target.closest('[data-act="single"]');
    if (single) { reanalyzePage(single.dataset.page, true); return; }
  });

  $('#reviewList').addEventListener('change', (e) => {
    const input = e.target.closest('input[type="checkbox"]');
    if (!input) return;
    const card = e.target.closest('[data-photo]');
    const p = findPhoto(card.dataset.photo);
    if (!p) return;
    p.sel = input.checked;
    p.userTouched = true;
    card.classList.toggle('is-on', p.sel);
    card.classList.toggle('is-off', !p.sel);
    const sel = state.photos.filter((x) => x.sel).length;
    const dup = state.photos.filter((x) => x.dup).length;
    $('#reviewSummary').textContent = `사진 ${state.photos.length}장 중 ${sel}장 담음 · 중복 의심 ${dup}장`;
  });

  $('#downloadZip').addEventListener('click', downloadZip);
  $('#shareZip').addEventListener('click', shareZip);
  $('#nextAlbum').addEventListener('click', finishAlbum);

  // 룩 카드 · 전후 비교 슬라이더
  $('#lookGrid').addEventListener('click', (e) => {
    const card = e.target.closest('[data-look]');
    if (card) setLook(card.dataset.look);
  });
  const setSplit = (v) => {
    $('#lookClip').style.clipPath = `inset(0 0 0 ${v}%)`;
    $('#lookHandle').style.left = `${v}%`;
  };
  $('#lookRange').addEventListener('input', (e) => setSplit(Number(e.target.value)));
  setSplit(Number($('#lookRange').value) || 55);

  $('#lightboxClose').addEventListener('click', closeLightbox);
  $('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') closeLightbox(); });
  $('#toggleBefore').addEventListener('click', toggleBeforeAfter);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.lightboxId) closeLightbox();
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.photos.length) { e.preventDefault(); e.returnValue = ''; }
  });
}

/* ── 시작 ─────────────────────────────────── */
function init() {
  loadSettings();
  $('#albumName').value = state.album;
  bind();
  applyMode();
  updateSettingsState();
  renderPages();
  renderReview();
  setScreen(1);
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (isIOS && !standalone) $('#iosHint').hidden = false;
}

init();

// 테스트/디버그용: ?debug=1 로 열면 내부 상태를 볼 수 있습니다.
if (new URLSearchParams(location.search).has('debug')) {
  window.__albumState = state;
  window.__albumFx = { enhanceCanvas, reduceGlare, applyLook, LOOKS };
  window.__albumCaps = { MAX_PAGE_SIDE, MAX_CROP_SIDE, MAX_PHOTO_SIDE, MAX_PHONE_SIDE, JPEG_Q };
}
