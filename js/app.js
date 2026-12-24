/**
 * 아로카(Aroka) — 앱 로직
 * ① 사진 올리기 → ② 분리·중복 확인 → ③ 앨범별 ZIP 저장
 */
import { analyzePage } from './detect.js';
import { enhanceCanvas, reduceGlare, applyLook, LOOKS, lookName } from './enhance.js';
import { hashCanvas, hashDistance, sigCorrelation } from './hash.js';
import { readPhotoMeta, fileHash, fmtBytes } from './organize.js';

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
  restoring: true,
  crop: null,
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
      for (const q of pool) {
        if (p.fileHash && q.fileHash && p.fileHash === q.fileHash) {
          best = { score: 1, label: photoLabel(q, false) };
        } else consider(q, false);
      }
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
    thumbBlob,
    thumbUrl: URL.createObjectURL(thumbBlob),
    pageId: page.id,
    quad: opts.quad || null,
    rotation: opts.rotation || 0,
    phash: hash.phash,
    dhash: hash.dhash,
    sig: hash.sig,
    bytes: blob.size,
    quality: passthrough ? 'original' : 'jpeg95',
    sourceName: opts.sourceName || '', folder: opts.folder || '날짜 미상', takenAt: opts.takenAt || null, gps: opts.gps || null, fileHash: opts.fileHash || '', sourceBytes: opts.sourceBytes || blob.size,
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
      page.thumbBlob = await canvasToBlob(makeThumb(canvas, 560), 'image/jpeg', 0.84);
      page.thumbUrl = URL.createObjectURL(page.thumbBlob);
      page.srcW = canvas.width; page.srcH = canvas.height;
      page.quads = analysis.quads.map((q) => q.pts);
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
        const photo = await makePhoto(crop, page, page.photos.length + 1, { quad: quads[i] ? quads[i].pts : null });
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
    page.thumbBlob = await canvasToBlob(makeThumb(canvas, 560), 'image/jpeg', 0.84);
    page.thumbUrl = URL.createObjectURL(page.thumbBlob);
    page.srcW = canvas.width; page.srcH = canvas.height; page.quads = [];
    const [meta, hash] = await Promise.all([readPhotoMeta(file), fileHash(file)]);
    if (!meta.screenshot && /png$/i.test(file.name||'') && !meta.gps && canvas.height > canvas.width * 1.6) { meta.folder = '스크린샷·영수증'; }
    const photo = await makePhoto(canvas, page, 1, {
      folder: meta.folder, takenAt: meta.takenAt ? meta.takenAt.toISOString() : null, gps: meta.gps, fileHash: hash, sourceBytes: file.size,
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
  organizeAnimated=false;
  state.busy = false;
  scheduleSaveSession();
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
/* 하단 도크는 스캔한 사진이 있을 때만 — 홈 첫 화면은 잘림 없이 한 화면에 */
function updateDock() {
  const has = state.photos.length > 0;
  document.body.classList.toggle('has-photos', has);
  document.body.classList.toggle('no-photos', !has);
  const inChannel = document.body.classList.contains('channel-home') || document.body.classList.contains('film-open');
  $('#dock1').hidden = inChannel || !(state.screen === 1 && has);
  $('#dock2').hidden = inChannel || state.screen !== 2;
  document.body.classList.toggle('has-dock', !$('#dock1').hidden || !$('#dock2').hidden);
}
function setScreen(n) {
  if ((n === 2 || n === 3) && !state.photos.length) n = 1;
  state.screen = n;
  $$('.screen').forEach((s) => s.classList.toggle('is-active', s.id === `screen-${n}`));
  $$('.step').forEach((b) => {
    if (b.dataset.goto === String(n)) b.setAttribute('aria-current', 'step');
    else b.removeAttribute('aria-current');
  });
  updateDock();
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
      <button class="pc-del" data-act="del" data-page="${p.id}" aria-label="${pageTitle(p)} 지우기"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <div class="pc-body">
        <p class="pc-title">${pageTitle(p)}</p>
        <p class="pc-meta">${meta}</p>
      </div>
    </article>`;
  }).join('');
  $('#toReview').disabled = state.photos.length === 0;
  updateDock();
  renderHomePreview();
  renderHomeLookBar();
  updateSettingsState();
}

function cardHtml(p) {
  const on = p.sel;
  return `<article class="photo-card ${on ? 'is-on' : 'is-off'} ${p.dup ? 'is-dup dup-scatter' : ''}" style="--tilt:${(parseInt(p.id.slice(2),36)%7)-3}deg" data-photo="${p.id}">
    <div class="thumb-wrap">
      <img src="${p.thumbUrl}" alt="${photoAlt(p)}" loading="lazy">
      <span class="check" aria-hidden="true">✓</span>
      ${p.dup ? `<span class="badge-dup" title="비슷한 사진: ${esc(p.dup.label)}">중복 의심 ${Math.round(p.dup.score * 100)}%</span>` : ''}
      <button class="btn-expand" data-act="view" data-photo="${p.id}" aria-label="${photoAlt(p)} 크게 보기"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/></svg></button>
      <input type="checkbox" ${on ? 'checked' : ''} aria-label="${photoAlt(p)} 담기">
    </div>
    <div class="photo-meta"><b>${photoKey(p)}</b><span>${p.w}×${p.h}</span></div>
    <div class="photo-actions">
      ${isPhoneMode() ? '' : `<button data-act="crop" data-photo="${p.id}">모서리 보정</button>`}
      <button data-act="rotate" data-photo="${p.id}">90° 회전</button>
    </div>
  </article>`;
}


let gaugeAnim=0, organizeAnimated=false;
function folderGroups(){
  const map=new Map();
  for(const p of state.photos){const k=p.folder||'날짜 미상';if(!map.has(k))map.set(k,[]);map.get(k).push(p);}
  return [...map.entries()].sort((a,b)=>a[0].localeCompare(b[0],'ko'));
}
function animateGauge(before,after){
  cancelAnimationFrame(gaugeAnim);
  const t0=performance.now(),dur=900;
  const step=(t)=>{const k=Math.min(1,(t-t0)/dur),e=1-Math.pow(1-k,3);
    const cur=before+(after-before)*e;
    $('#gaugeAfter').textContent=fmtBytes(cur);
    $('#gaugeSaved').textContent=`용량 ${fmtBytes(Math.max(0,before-cur))} 확보!`;
    const blocks=$$('#blockGauge i');const on=Math.round(blocks.length*(before?cur/before:0));
    blocks.forEach((b,i)=>b.classList.toggle('off',i>=on));
    if(k<1)gaugeAnim=requestAnimationFrame(step);};
  gaugeAnim=requestAnimationFrame(step);
}
function flyToFolders(){
  if(organizeAnimated||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  organizeAnimated=true;
  const cards=$$('#reviewList .photo-card').slice(0,24);
  cards.forEach((card,i)=>{
    const p=findPhoto(card.dataset.photo);if(!p)return;
    const target=document.querySelector(`[data-folder="${CSS.escape(p.folder||'날짜 미상')}"]`);
    const img=card.querySelector('img');if(!target||!img)return;
    const a=img.getBoundingClientRect(),b=target.getBoundingClientRect();
    const ghost=img.cloneNode();ghost.className='fly-thumb';
    Object.assign(ghost.style,{left:a.left+'px',top:a.top+'px',width:a.width+'px',height:a.height+'px'});
    document.body.appendChild(ghost);
    requestAnimationFrame(()=>{ghost.style.transform=`translate(${b.left+b.width/2-(a.left+a.width/2)}px,${b.top+b.height/2-(a.top+a.height/2)}px) scale(.12) rotate(${(i%5-2)*5}deg)`;ghost.style.opacity='0';});
    setTimeout(()=>ghost.remove(),850+i*35);
    ghost.style.transitionDelay=(i*35)+'ms';
  });
}
function renderOrganize(){
  const panel=$('#organizePanel');if(!panel)return;
  const phone=isPhoneMode()&&state.photos.length>0;
  panel.hidden=!phone;if(!phone)return;
  const total=state.photos.reduce((s,p)=>s+(p.sourceBytes||p.bytes||0),0);
  const kept=state.photos.filter(p=>p.sel).reduce((s,p)=>s+(p.sourceBytes||p.bytes||0),0);
  const dup=state.photos.filter(p=>p.dup).length;
  $('#dupBadge').textContent=`중복 사진 ${dup}장`;
  $('#gaugeBefore').textContent=fmtBytes(total);
  if(!$('#blockGauge').children.length)$('#blockGauge').innerHTML='<i></i>'.repeat(40);
  animateGauge(total,kept);
  $('#folderGrid').innerHTML=folderGroups().map(([name,items])=>{
    const bytes=items.filter(p=>p.sel).reduce((s,p)=>s+(p.sourceBytes||p.bytes||0),0);
    const thumbs=items.slice(0,4).map(p=>`<img src="${p.thumbUrl}" alt="">`).join('');
    return `<article class="folder-card" data-folder="${esc(name)}"><div class="folder-thumbs">${thumbs}</div><b>${esc(name)}</b><small>${items.length}장 · ${fmtBytes(bytes)}</small></article>`;
  }).join('');
  $('#cleanDup').disabled=!dup;
  $('#cleanDup').textContent=dup?`중복 ${dup}장 한 번에 정리`:'중복 사진 없음';
}
function renderReview() {
  if(!isPhoneMode()) renderOrganize();
  const total = state.photos.length;
  const sel = state.photos.filter((p) => p.sel).length;
  const dup = state.photos.filter((p) => p.dup).length;
  $('#reviewSummary').textContent = total
    ? `사진 ${total}장 중 ${sel}장 담음 · 중복 의심 ${dup}장`
    : '아직 사진이 없어요';

  if (isPhoneMode()) {
    $('#reviewList').innerHTML = state.photos.length
      ? folderGroups().map(([name,items])=>`<section class="page-block">
          <div class="page-block-head"><p class="pb-title">${esc(name)} <span>${items.length}장</span></p></div>
          <div class="photo-grid">${items.map(cardHtml).join('')}</div>
        </section>`).join('')
      : '<p class="empty">아직 사진이 없어요. 1단계에서 폰 사진을 골라 주세요.</p>';
    renderOrganize();
    if(state.screen===2) requestAnimationFrame(flyToFolders);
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
        ${lookCache.thumbs.get(l.id) ? `<img src="${lookCache.thumbs.get(l.id)}" alt="">` : ''}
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
  renderHomeLookBar();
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
  if (isPhoneMode()) {
    folderGroups().forEach(([fname, items]) => {
      const kept = items.filter((p) => p.sel);
      if (kept.length) lines.push(`  ${fname}/ (${kept.length}장)`);
    });
  } else {
    const max = 8;
    sel.slice(0, max).forEach((p, i) => lines.push(`  ${String(i + 1).padStart(3, '0')}.jpg`));
    if (sel.length > max) lines.push(`  … 외 ${sel.length - max}장`);
  }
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
  scheduleSaveSession();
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
      let foundQuads = [];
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
          foundQuads = best.quads.map((q) => q.pts);
          crops = best.quads.length
            ? best.quads.map((q) => best.analysis.crop(q, MAX_CROP_SIDE))
            : [best.analysis.fullCrop(MAX_CROP_SIDE)];
        } finally {
          best.analysis.dispose();
        }
      }

      page.quads = single ? [] : foundQuads;
      page.srcW = canvas.width; page.srcH = canvas.height;
      // 기존 사진 정리
      const old = page.photos;
      page.photos = [];
      state.photos = state.photos.filter((p) => !old.includes(p));
      old.forEach(revokePhoto);

      for (let ci = 0; ci < crops.length; ci++) {
        const crop = crops[ci];
        if (!crop) continue;
        const photo = await makePhoto(crop, page, page.photos.length + 1, { quad: foundQuads[ci] || null });
        if (photo) page.photos.push(photo);
        crop.width = 0; crop.height = 0;
      }
      state.photos.push(...page.photos);
      state.photos.sort((a, b) => (a.pageNo - b.pageNo) || (a.idx - b.idx));
      recomputeDuplicates();
      renderPages();
      renderReview();
      scheduleSaveSession();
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
    const zipPath = phone ? `${safeName(p.folder || '날짜 미상')}/${fn}` : fn;
    folder.file(zipPath, blob);
    rows.push([
      i + 1,
      csvCell(phone ? `${p.folder || '날짜 미상'}/${fn}` : fn),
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
    const data = { files: [lastZip], title: safeName(state.album), text: '아로카로 정리한 사진' };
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
  clearSession();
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
  restoreSession().finally(() => { state.restoring = false; });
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

  $('#heroTitle').textContent = phone ? '폰 사진을 골라 주세요' : '앨범 페이지를 찍어 주세요';
  $('#heroSub').textContent = phone
    ? '자르기 없이 중복만 걸러 ZIP으로 묶어 드려요'
    : '사진을 자동으로 찾아 낱장으로 나눠 드려요';
  $('#previewStatus').textContent = phone
    ? '폰 사진 중복 감지 · 자르기 없이 룩 적용'
    : '자동 앨범 영역 감지 · AI 반사 제거 활성화됨';
  $('#scanMainLabel').textContent = phone ? '폰 사진 고르기' : '앨범 스캔 시작';
  $('#libTitle').textContent = phone ? '사진첩에서 여러 장 고르기' : '사진첩에서 여러 장 고르기';
  $('#libSub').textContent = phone ? '· 자르기 없음' : '· 여러 장 한 번에';
  $('#btnFolder').hidden = !phone;
  $('#btnFlash').setAttribute('aria-pressed', String(!!state.settings.glare));
  $('#albumLabel').textContent = phone ? '저장 폴더 이름' : '앨범 이름';
  $('#qualityNote').textContent = phone
    ? '폰 사진은 원본 해상도 그대로 담고, 보정을 꺼 두면 파일을 다시 압축하지도 않아요.'
    : '사진은 원본 해상도 그대로, JPEG 95% 고화질로 저장돼요.';
  $('#noticeText').textContent = '작업 중인 사진은 이 기기의 임시 저장소에만 보관돼 이어서 할 수 있어요. 서버로 업로드되지 않습니다.';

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

/* ── 메인 프리뷰 · 룩 바 ───────────────────── */
const LOOK_FILTER = {
  original: 'none', leica: 'grayscale(1) contrast(1.12)', kodak: 'sepia(.32) saturate(1.18) hue-rotate(-8deg)',
  pana: 'saturate(.88) contrast(.96) hue-rotate(4deg)', ccd: 'saturate(1.38) contrast(1.12)', canon: 'saturate(1.06) contrast(1.05) brightness(1.03)',
};
function setCompareSplit(v) {
  const x = clamp(v, 0, 100);
  $('#compareClip').style.clipPath = `inset(0 0 0 ${x}%)`;
  $('#compareHandle').style.left = `${x}%`;
  const glare = $('#compareGlare'); if (glare) glare.style.width = `${x}%`;
  if (Number($('#compareRange').value) !== x) $('#compareRange').value = x;
}
function renderHomePreview() {
  const rep = state.photos.find((p) => p.sel) || state.photos[0];
  const has = !!rep;
  $('#compareEmpty').hidden = true;
  $('#compareBefore').hidden = false;
  $('#compareClip').hidden = false;
  if (!has) {
    $('#compareBefore').src = (window.ARCA_SAMPLE_PHOTO || '');
    $('#compareAfter').src = (window.ARCA_SAMPLE_PHOTO || '');
    $('#previewStatus').textContent = '자동 앨범 영역 감지 · AI 반사 제거 활성화됨';
  }
  if (has) {
    $('#compareBefore').src = rep.urlOrig || rep.url;
    $('#compareAfter').src = rep.url;
    $('#previewStatus').textContent = isPhoneMode()
      ? `폰 사진 ${state.photos.length}장 · 중복 감지 완료`
      : `자동 앨범 영역 감지 · 사진 ${state.photos.length}장 · 반사 제거 ${state.settings.glare ? '활성화됨' : '꺼짐'}`;
  }
}
function renderHomeLookBar() {
  const rep = state.photos.find((p) => p.sel) || state.photos[0];
  $('#homeLookBar').innerHTML = LOOKS.map((l) => {
    const on = state.settings.look === l.id;
    const thumb = lookCache.thumbs.get(l.id) || (rep ? rep.thumbUrl : (window.ARCA_SAMPLE_PHOTO || ''));
    return `<button class="home-look ${on ? 'is-on' : ''}" data-home-look="${l.id}" role="radio" aria-checked="${on}" title="${esc(l.name)}">
      <span class="home-look-thumb" style="--chip:${l.chip || '#6b5a43'}">${thumb ? `<img src="${thumb}" alt="" style="filter:${LOOK_FILTER[l.id] || 'none'}">` : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-4.5-4.5L9 18"/></svg>'}</span>
      <span class="home-look-label">${esc(l.bar || l.short || l.name)}</span></button>`;
  }).join('');
}

/* ── 90° 회전 ─────────────────────────────── */
async function rotateCanvas90(canvas) {
  const out = document.createElement('canvas');
  out.width = canvas.height; out.height = canvas.width;
  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return out;
}
async function rotatePhoto(id) {
  const p = findPhoto(id);
  if (!p || state.busy) return;
  state.busy = true;
  showProcessing('사진을 90° 돌리는 중…', 30, '기기 안에서만 처리돼요.');
  try {
    const base = await blobToCanvas(p.blob);
    const rotated = await rotateCanvas90(base);
    let origBlob = null;
    if (p.blobOrig) {
      const oc = await blobToCanvas(p.blobOrig);
      const orc = await rotateCanvas90(oc);
      origBlob = await canvasToBlob(orc, 'image/jpeg', JPEG_Q);
      oc.width = 0; oc.height = 0; orc.width = 0; orc.height = 0;
    }
    const blob = await canvasToBlob(rotated, 'image/jpeg', JPEG_Q);
    const thumbBlob = await canvasToBlob(makeThumb(rotated), 'image/jpeg', 0.82);
    const hash = hashCanvas(rotated);
    revokePhoto(p);
    p.blob = blob; p.blobOrig = origBlob; p.thumbBlob = thumbBlob;
    p.url = URL.createObjectURL(blob);
    p.urlOrig = origBlob ? URL.createObjectURL(origBlob) : null;
    p.thumbUrl = URL.createObjectURL(thumbBlob);
    p.w = rotated.width; p.h = rotated.height; p.bytes = blob.size;
    p.phash = hash.phash; p.dhash = hash.dhash; p.sig = hash.sig;
    p.quality = 'jpeg95'; p.rotation = ((p.rotation || 0) + 90) % 360;
    base.width = 0; base.height = 0; rotated.width = 0; rotated.height = 0;
    recomputeDuplicates(); revokeLookCache();
    renderPages(); renderReview();
    if (state.lightboxId === id) openLightbox(id);
    if (state.screen === 3) renderSave();
    scheduleSaveSession();
    toast('90° 돌렸어요');
  } catch (e) { console.error(e); toast('회전하지 못했어요'); }
  finally { state.busy = false; hideProcessing(); }
}

/* ── 수동 4점 모서리 보정 ──────────────────── */
function cropStageRect() {
  const stage = $('#cropStage'); const img = $('#cropImg');
  const sr = stage.getBoundingClientRect();
  const scale = Math.min(sr.width / img.naturalWidth, sr.height / img.naturalHeight);
  const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
  return { left: (sr.width - w) / 2, top: (sr.height - h) / 2, w, h, stage: sr };
}
function paintCropEditor() {
  if (!state.crop) return;
  const r = cropStageRect();
  const pts = state.crop.pts.map((q) => ({ x: r.left + q.x * r.w, y: r.top + q.y * r.h }));
  $('#cropSvg').setAttribute('viewBox', `0 0 ${r.stage.width} ${r.stage.height}`);
  $('#cropPoly').setAttribute('points', pts.map((q) => `${q.x},${q.y}`).join(' '));
  $$('.crop-handle').forEach((h, i) => { h.style.left = `${pts[i].x}px`; h.style.top = `${pts[i].y}px`; });
}
async function openCropEditor(photoId) {
  const p = findPhoto(photoId);
  const page = p && state.pages.find((pg) => pg.id === p.pageId) || state.pages.find((pg) => pg.photos.includes(p));
  if (!p || !page || !page.file) { toast('원본 페이지를 찾을 수 없어요'); return; }
  showProcessing('모서리 보정 화면을 여는 중…', 20, '기기 안에서만 처리돼요.');
  try {
    const { canvas } = await decodeImage(page.file, 1800);
    const blob = await canvasToBlob(canvas, 'image/jpeg', 0.9);
    const url = URL.createObjectURL(blob);
    const W = page.srcW || canvas.width, H = page.srcH || canvas.height;
    const fallback = [{ x: .06, y: .06 }, { x: .94, y: .06 }, { x: .94, y: .94 }, { x: .06, y: .94 }];
    const pts = p.quad && p.quad.length === 4
      ? p.quad.map((q) => ({ x: clamp(q.x / W, 0, 1), y: clamp(q.y / H, 0, 1) }))
      : fallback;
    state.crop = { photoId, pageId: page.id, url, pts, autoPts: pts.map((q) => ({ ...q })), rotation: 0, srcW: W, srcH: H };
    $('#cropImg').src = url;
    $('#cropEditor').hidden = false;
    document.body.style.overflow = 'hidden';
    $('#cropImg').onload = () => paintCropEditor();
    requestAnimationFrame(paintCropEditor);
  } catch (e) { console.error(e); toast('보정 화면을 열지 못했어요'); }
  finally { hideProcessing(); }
}
function closeCropEditor() {
  if (state.crop && state.crop.url) URL.revokeObjectURL(state.crop.url);
  state.crop = null;
  $('#cropEditor').hidden = true;
  document.body.style.overflow = '';
}
function startCropDrag(e) {
  if (!state.crop) return;
  e.preventDefault();
  const idx = Number(e.currentTarget.dataset.corner);
  const move = (ev) => {
    const r = cropStageRect();
    state.crop.pts[idx] = {
      x: clamp((ev.clientX - r.stage.left - r.left) / r.w, 0, 1),
      y: clamp((ev.clientY - r.stage.top - r.top) / r.h, 0, 1),
    };
    paintCropEditor();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}
function rotateCropEditor() {
  if (!state.crop) return;
  // 화면 기준 90° 회전: 점 순서를 돌려 적용 시 회전으로 반영
  state.crop.rotation = ((state.crop.rotation || 0) + 90) % 360;
  state.crop.pts = state.crop.pts.map((q) => ({ x: 1 - q.y, y: q.x }));
  // 순서를 TL,TR,BR,BL 로 다시 맞춤
  const [a, b, c, d] = state.crop.pts;
  state.crop.pts = [d, a, b, c];
  paintCropEditor();
  toast('90° 회전을 예약했어요 · 자르기를 누르면 적용돼요');
}
function resetCropEditor() {
  if (!state.crop) return;
  state.crop.pts = state.crop.autoPts.map((q) => ({ ...q }));
  state.crop.rotation = 0;
  paintCropEditor();
}
async function applyCropEditor() {
  if (!state.crop || state.busy) return;
  const cropState = state.crop;
  const p = findPhoto(cropState.photoId);
  const page = state.pages.find((pg) => pg.id === cropState.pageId);
  if (!p || !page) { closeCropEditor(); return; }
  state.busy = true;
  showProcessing('모서리대로 다시 자르는 중…', 25, '고화질로 다시 저장해요.');
  try {
    const { canvas } = await decodeImage(page.file, MAX_PAGE_SIDE);
    const pts = cropState.pts.map((q) => ({ x: q.x * canvas.width, y: q.y * canvas.height }));
    const analysis = analyzePage(canvas, { sensitivity: state.settings.sensitivity });
    let cropped = analysis.crop({ pts }, MAX_CROP_SIDE);
    analysis.dispose();
    if (cropped && cropState.rotation) {
      let turns = cropState.rotation / 90;
      while (turns-- > 0) {
        const next = await rotateCanvas90(cropped);
        cropped.width = 0; cropped.height = 0; cropped = next;
      }
    }
    if (!cropped) throw new Error('crop failed');
    const fresh = await makePhoto(cropped, page, p.idx, { quad: pts, rotation: cropState.rotation });
    cropped.width = 0; cropped.height = 0; canvas.width = 0; canvas.height = 0;
    if (!fresh) throw new Error('photo failed');
    fresh.id = p.id; fresh.sel = p.sel; fresh.userTouched = p.userTouched;
    const pi = page.photos.indexOf(p); if (pi >= 0) page.photos[pi] = fresh;
    const si = state.photos.indexOf(p); if (si >= 0) state.photos[si] = fresh;
    revokePhoto(p);
    recomputeDuplicates(); revokeLookCache();
    closeCropEditor();
    renderPages(); renderReview();
    scheduleSaveSession();
    toast('모서리를 고쳐 다시 잘랐어요');
  } catch (e) { console.error(e); toast('다시 자르지 못했어요. 모서리가 겹치지 않게 해 주세요.'); }
  finally { state.busy = false; hideProcessing(); }
}

/* ── IndexedDB 이어하기 임시 저장 (기기 내에만) ── */
const IDB_NAME = 'albus-session'; // 내부 저장소 이름: 기존 이어하기 세션 보존용으로 유지
let saveTimer = 0;
function idbOpen() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('no idb'));
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbSet(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readonly');
    const req = tx.objectStore('kv').get(key);
    req.onsuccess = () => { db.close(); resolve(req.result || null); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}
async function idbDel(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').delete(key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
function scheduleSaveSession() {
  if (state.restoring) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSession, 450);
}
async function saveSession() {
  if (state.restoring) return;
  try {
    if (!state.pages.length) { await idbDel('session'); return; }
    const data = {
      v: 1, savedAt: Date.now(), mode: state.mode, album: state.album,
      settingsAll: state.settingsAll,
      pages: state.pages.map((pg) => ({
        id: pg.id, no: pg.no, fallback: pg.fallback, phone: pg.phone,
        srcW: pg.srcW || 0, srcH: pg.srcH || 0, quads: pg.quads || [],
        fileBlob: pg.file || null, fileName: pg.file ? pg.file.name : '', fileType: pg.file ? pg.file.type : '',
        thumbBlob: pg.thumbBlob || null,
        photoIds: pg.photos.map((x) => x.id),
      })),
      photos: state.photos.map((x) => ({
        id: x.id, mode: x.mode, albumName: x.albumName, pageNo: x.pageNo, idx: x.idx,
        w: x.w, h: x.h, blob: x.blob, blobOrig: x.blobOrig, thumbBlob: x.thumbBlob,
        phash: x.phash, dhash: x.dhash, sig: x.sig, bytes: x.bytes, quality: x.quality,
        sourceName: x.sourceName, folder: x.folder, takenAt: x.takenAt, gps: x.gps, fileHash: x.fileHash, sourceBytes: x.sourceBytes, sel: x.sel, userTouched: x.userTouched,
        autoExcluded: x.autoExcluded, pageId: x.pageId, quad: x.quad, rotation: x.rotation || 0,
      })),
    };
    await idbSet('session', data);
  } catch (e) { console.warn('이어하기 저장 실패', e); }
}
async function clearSession() {
  clearTimeout(saveTimer);
  try { await idbDel('session'); } catch (e) { /* 무시 */ }
}
async function restoreSession() {
  try {
    const data = await idbGet('session');
    if (!data || !Array.isArray(data.pages) || !data.pages.length) return;
    state.mode = data.mode === 'phone' ? 'phone' : 'album';
    if (data.settingsAll) {
      Object.assign(state.settingsAll.album, pickSettings(data.settingsAll.album));
      Object.assign(state.settingsAll.phone, pickSettings(data.settingsAll.phone));
      const look = data.settingsAll[state.mode] && data.settingsAll[state.mode].look;
      if (LOOKS.some((l) => l.id === look)) { state.settingsAll.album.look = look; state.settingsAll.phone.look = look; }
    }
    state.settings = state.settingsAll[state.mode];
    state.album = data.album || state.album;
    $('#albumName').value = state.album;
    const photos = (data.photos || []).map((x) => ({
      ...x, dup: null,
      url: URL.createObjectURL(x.blob),
      urlOrig: x.blobOrig ? URL.createObjectURL(x.blobOrig) : null,
      thumbUrl: x.thumbBlob ? URL.createObjectURL(x.thumbBlob) : URL.createObjectURL(x.blob),
    }));
    const byId = new Map(photos.map((x) => [x.id, x]));
    state.photos = photos;
    state.pages = data.pages.map((pg) => ({
      id: pg.id, no: pg.no, fallback: pg.fallback, phone: pg.phone,
      srcW: pg.srcW, srcH: pg.srcH, quads: pg.quads || [],
      file: pg.fileBlob ? new File([pg.fileBlob], pg.fileName || 'page.jpg', { type: pg.fileType || pg.fileBlob.type || 'image/jpeg' }) : null,
      thumbBlob: pg.thumbBlob || null,
      thumbUrl: pg.thumbBlob ? URL.createObjectURL(pg.thumbBlob) : null,
      photos: (pg.photoIds || []).map((id) => byId.get(id)).filter(Boolean),
    }));
    recomputeDuplicates();
    applyMode();
    renderPages(); renderReview();
    toast(`이어서 할 수 있게 사진 ${state.photos.length}장을 불러왔어요`, 3000);
  } catch (e) { console.warn('이어하기 불러오기 실패', e); }
}



/* ── 아로카 3채널 홈 · 감성필름 색감 ────────── */
function showChannelHome() {
  document.body.classList.add('channel-home');
  document.body.classList.remove('film-open');
  $('#filmScreen').hidden = true;
  updateDock();
  window.scrollTo(0, 0);
}
function enterChannel(channel) {
  if (channel === 'film') {
    document.body.classList.remove('channel-home');
    document.body.classList.add('film-open');
    $('#filmScreen').hidden = false;
    renderFilmScreen();
    updateDock();
    window.scrollTo(0, 0);
    return;
  }
  const mode = channel === 'phone' ? 'phone' : 'album';
  if (mode !== state.mode && state.photos.length) {
    // 올린 사진이 있으면 모드 전환이 막히므로, 현재 모드 화면으로만 들어간다
    setMode(mode);
    if (state.mode !== mode) return;
  } else if (mode !== state.mode) {
    setMode(mode);
  }
  document.body.classList.remove('channel-home', 'film-open');
  $('#filmScreen').hidden = true;
  setScreen(1);
}
function renderFilmScreen() {
  const rep = state.photos.find((p) => p.sel) || state.photos[0];
  const src = rep ? (rep.urlOrig || rep.url) : (window.ARCA_SAMPLE_PHOTO || '');
  $('#filmBefore').src = src;
  $('#filmAfter').src = src;
  paintFilmLook();
  $('#filmGrid').innerHTML = LOOKS.map((l) => {
    const on = state.settings.look === l.id;
    const thumb = lookCache.thumbs.get(l.id) || (rep ? rep.thumbUrl : (window.ARCA_SAMPLE_PHOTO || ''));
    return `<button class="look-card film-card ${on ? 'is-on' : ''}" data-film-look="${l.id}" role="radio" aria-checked="${on}" title="${esc(l.name)}">
      <span class="look-thumb" style="--chip:${l.chip || '#6b5a43'}">${thumb ? `<img src="${thumb}" alt="" style="filter:${LOOK_FILTER[l.id] || 'none'}">` : ''}<em class="look-era">${esc(l.era || '')}</em></span>
      <span class="look-name">${esc(l.title || l.name)}</span>
      <span class="look-sub">${esc(l.meta || l.sub || '')}</span></button>`;
  }).join('');
}
function paintFilmLook() {
  const id = state.settings.look;
  $('#filmAfter').style.filter = LOOK_FILTER[id] || 'none';
  $('#filmAfterTag').textContent = `적용 후 · ${lookShort(id)}`;
  $('#filmNote').textContent = id === 'original'
    ? '원본 그대로 저장돼요. 다른 룩을 고르면 저장할 사진 전체에 입혀집니다.'
    : `'${lookName(id)}' 룩이 저장할 사진 전체에 입혀져요.`;
  $$('[data-film-look]').forEach((c) => {
    const on = c.dataset.filmLook === id;
    c.classList.toggle('is-on', on);
    c.setAttribute('aria-checked', String(on));
  });
}
function setFilmSplit(v) {
  const x = clamp(v, 0, 100);
  $('#filmClip').style.clipPath = `inset(0 0 0 ${x}%)`;
  $('#filmHandle').style.left = `${x}%`;
}

/* ── 이벤트 연결 ───────────────────────────── */
function bind() {
  $$('[data-channel]').forEach((b) => b.addEventListener('click', () => enterChannel(b.dataset.channel)));
  $$('[data-go-home]').forEach((b) => b.addEventListener('click', showChannelHome));
  $('#btnChannelHome').addEventListener('click', showChannelHome);
  $('#filmGrid').addEventListener('click', (e) => {
    const card = e.target.closest('[data-film-look]');
    if (!card) return;
    setLook(card.dataset.filmLook);
    paintFilmLook();
    renderHomeLookBar();
  });
  $('#filmRange').addEventListener('input', (e) => setFilmSplit(Number(e.target.value)));
  setFilmSplit(Number($('#filmRange').value) || 55);
  $$('.mode-btn').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('#btnCamera').addEventListener('click', () => (isPhoneMode() ? $('#fileLibrary') : $('#fileCamera')).click());
  $('#btnUsb').addEventListener('click', () => {
    if (!state.photos.some((p) => p.sel)) { toast('먼저 사진을 스캔하고 담을 사진을 골라 주세요'); return; }
    setScreen(3);
    downloadZip();
  });
  $('#btnSettings').addEventListener('click', () => {
    const panel = $('#settingsPanel');
    const open = !panel.classList.contains('is-open');
    panel.classList.toggle('is-open', open);
    panel.open = open;
  });
  $('#settingsPanel').querySelector('summary').addEventListener('click', (e) => {
    const panel = $('#settingsPanel');
    if (panel.classList.contains('is-open')) {
      e.preventDefault();
      panel.classList.remove('is-open');
      panel.open = false;
    }
  });
  $('#btnFlash').addEventListener('click', () => {
    state.settings.glare = !state.settings.glare;
    $('#optGlare').checked = state.settings.glare;
    $('#btnFlash').setAttribute('aria-pressed', String(state.settings.glare));
    saveSettings(); updateSettingsState(); scheduleSaveSession();
    toast(state.settings.glare ? '반사광 제거를 켰어요 · 새로 올리는 사진부터 적용돼요' : '반사광 제거를 껐어요');
  });
  $('#compareRange').addEventListener('input', (e) => setCompareSplit(Number(e.target.value)));
  $('#homeLookBar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-home-look]');
    if (b) setLook(b.dataset.homeLook);
  });
  $('#btnLibrary').addEventListener('click', () => $('#fileLibrary').click());
  $('#btnFolder').addEventListener('click', () => $('#fileFolder').click());
  $('#cleanDup').addEventListener('click', () => {
    state.photos.forEach((p) => { if (p.dup) { p.sel = false; p.userTouched = true; } });
    renderReview(); scheduleSaveSession(); toast('중복 사진을 한 번에 정리했어요');
  });

  ['#fileCamera', '#fileLibrary', '#fileFolder'].forEach((sel) => {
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
    saveSettings(); scheduleSaveSession();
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
      clearSession();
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
    renderReview(); scheduleSaveSession();
  });
  $('#selectNone').addEventListener('click', () => {
    state.photos.forEach((p) => { p.sel = false; p.userTouched = true; });
    renderReview(); scheduleSaveSession();
  });
  $('#unselectDup').addEventListener('click', () => {
    state.photos.forEach((p) => { p.sel = !p.dup; p.userTouched = true; });
    renderReview(); scheduleSaveSession();
  });

  $('#reviewList').addEventListener('click', (e) => {
    const view = e.target.closest('[data-act="view"]');
    if (view) { openLightbox(view.dataset.photo); return; }
    const re = e.target.closest('[data-act="reanalyze"]');
    if (re) { reanalyzePage(re.dataset.page, false); return; }
    const single = e.target.closest('[data-act="single"]');
    if (single) { reanalyzePage(single.dataset.page, true); return; }
    const crop = e.target.closest('[data-act="crop"]');
    if (crop) { openCropEditor(crop.dataset.photo); return; }
    const rot = e.target.closest('[data-act="rotate"]');
    if (rot) { rotatePhoto(rot.dataset.photo); return; }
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
    renderOrganize();
    scheduleSaveSession();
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
  $('#rotatePhoto').addEventListener('click', () => { if (state.lightboxId) rotatePhoto(state.lightboxId); });
  $('#cropClose').addEventListener('click', closeCropEditor);
  $('#cropApply').addEventListener('click', applyCropEditor);
  $('#cropRotate').addEventListener('click', rotateCropEditor);
  $('#cropReset').addEventListener('click', resetCropEditor);
  $$('.crop-handle').forEach((h) => h.addEventListener('pointerdown', startCropDrag));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.crop) closeCropEditor();
    else if (e.key === 'Escape' && state.lightboxId) closeLightbox();
    else if (e.key === 'Escape') {
      const panel = $('#settingsPanel');
      panel.classList.remove('is-open');
      panel.open = false;
    }
  });

  window.addEventListener('resize', () => paintCropEditor());
  window.addEventListener('beforeunload', (e) => {
    if (state.busy) { e.preventDefault(); e.returnValue = ''; }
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
  showChannelHome();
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
