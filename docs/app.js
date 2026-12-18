// Kanojo x Kanojo x Kanojo — UMD Video disc ported to a PWA.
//
// The menu layout, textures and script flow are derived from the original
// disc's RCO resources (JA100000/JA100001/JA100002) and UMDPlay's analysis.
// Video is stream-copied from the disc's .MPS streams; the original ATRAC3+
// audio is decoded at runtime by the C++ core compiled to WebAssembly.

import { AtracAudioEngine, loadAtracWasm } from './atrac.js';
import { DiscStore, formatBytes } from './store.js';
import { SCENE_CONTROL, TRANSITIONS, PASSWORD_PATTERN } from './scene-data.js';

const $ = (id) => document.getElementById(id);
const STORE_PROGRESS = 'knj.progress.v1';
const STORE_BOOKMARKS = 'knj.bookmarks.v1';
const STORE_SETTINGS = 'knj.settings.v1';
const STORE_GAME = 'knj.game.v1';

const state = {
  catalog: null,
  store: null,
  screen: 'boot',
  track: null,
  video: null,
  engine: null,
  wasmPromise: null,
  audioError: null,
  playToken: 0,
  progressTimer: 0,
  idleTimer: 0,
  gameRaf: 0,
  seeking: false,
  panelTab: 'chapters',
  chapterIndex: -1,
  sceneFilter: 'all',
  reels: [0, 0, 0, 0, 0, 6],
  selectedReel: 5,
  loadMsg: 1,
  pw: [0, 0, 0, 0],
  bookmarks: [],
  volume: 0.8,
  muted: false,
  rotation: 0,
  pendingResume: null,
  titleVideoReady: false,
  // Interactive disc flow state (SceneControl + VSMX subroutine branch table).
  game: {
    active: false,
    scene: 100,
    flags: [0, 0, 0, 0, 0, 0, 0, 0, 0],
    select: null,
    pendingRestoreSelect: null,
    markTriggered: false,
  },
};

// ── Small helpers ───────────────────────────────────────────────────────────
const pad5 = (n) => String(n).replace(/[^0-9]/g, '').padStart(5, '0').slice(-5);

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

let toastTimer = 0;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function rcoUrl(rco, name) {
  const file = state.catalog?.rco?.[rco]?.images?.[name]?.file;
  if (!file) return null;
  return state.store ? state.store.cachedUrl(file) : './' + file;
}

function applyTexButton(btn, rco, names, fallback) {
  if (!btn) return;
  const list = names.length === 2 ? [names[0], names[0], names[1]] : names;
  btn.innerHTML = '';
  let count = 0;
  for (let i = 0; i < 3; i++) {
    const url = rcoUrl(rco, list[i]);
    if (!url) continue;
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    img.draggable = false;
    img.className = ['tex-base', 'tex-hover', 'tex-active'][i];
    btn.appendChild(img);
    count++;
  }
  if (!count) {
    const fb = document.createElement('span');
    fb.className = 'btn-fallback';
    fb.textContent = fallback || btn.getAttribute('aria-label') || 'OK';
    btn.appendChild(fb);
  }
}

function setImg(el, rco, name) {
  if (!el) return;
  const url = rcoUrl(rco, name);
  if (url) {
    el.src = url;
    el.style.visibility = '';
  } else {
    el.removeAttribute('src');
    el.style.visibility = 'hidden';
  }
}

function findTrack(number) {
  if (!state.catalog) return null;
  const num = pad5(number);
  return state.catalog.tracks.find((t) => t.number === num) || null;
}

function availableTracks() {
  return state.catalog.tracks.filter((t) => t.available && !t.placeholder);
}

function nextAvailableTrack(track, dir) {
  const list = availableTracks();
  if (!list.length) return null;
  const idx = list.findIndex((t) => t.number === track.number);
  const next = idx + dir;
  if (next < 0 || next >= list.length) return null;
  return list[next];
}

function getDuration() {
  const v = state.video;
  if (v && Number.isFinite(v.duration) && v.duration > 0) return v.duration;
  return state.track?.duration || 0;
}

// ── Disc flow helpers (SceneControl / VSMX branch table) ────────────────────
function sceneInfo(scene) {
  const e = SCENE_CONTROL[String(scene)];
  return e ? { playlist: e[0], saveNo: e[1], clip: e[0] % 100 } : null;
}

function sceneClip(scene) {
  const info = sceneInfo(scene);
  return info ? info.clip : null;
}

function scenePlaylist(scene) {
  const info = sceneInfo(scene);
  return info ? info.playlist : null;
}

function sceneSaveNo(scene) {
  const info = sceneInfo(scene);
  return info ? info.saveNo : 0;
}

function sceneForClip(clipNumber) {
  const clip = Number(clipNumber) || 0;
  let best = null;
  for (const key of Object.keys(SCENE_CONTROL)) {
    const scene = Number(key);
    if (sceneClip(scene) !== clip) continue;
    if (best == null || scenePlaylist(scene) < scenePlaylist(best)) best = scene;
  }
  return best;
}

function isSpecialSelectPage(scene) {
  if (scene === 282) return 5;
  if (scene >= 119 && scene <= 124) return 4;
  return 0;
}

function calcOneDigit(n) {
  n = Number(n) || 0;
  if (n < 0) return '0';
  if (n > 9) return '9';
  return String(Math.trunc(n));
}

function makePassword(scene, flags) {
  let saveStr = String(sceneSaveNo(scene));
  if (saveStr.length < 2) saveStr = ('0' + saveStr).substring(0, 2);
  const saveNum = parseInt(saveStr, 10) || 0;
  const arr = new Array(6);
  if (saveNum >= 22 || saveNum === 15) {
    arr[0] = calcOneDigit(flags[5]);
    arr[1] = calcOneDigit(flags[6]);
    arr[2] = calcOneDigit(flags[7]);
    arr[3] = '0';
    arr[4] = saveStr.charAt(0);
    arr[5] = saveStr.charAt(1);
  } else {
    arr[0] = calcOneDigit(flags[0]);
    arr[1] = calcOneDigit(flags[1]);
    arr[2] = calcOneDigit(flags[2]);
    arr[3] = calcOneDigit(flags[3]);
    arr[4] = saveStr.charAt(0);
    arr[5] = saveStr.charAt(1);
  }
  const last = parseInt(arr[5], 10) || 0;
  const row = PASSWORD_PATTERN[last] || PASSWORD_PATTERN[0];
  const out = [
    arr[5],
    arr[row[0] - 1],
    arr[row[1] - 1],
    arr[row[2] - 1],
    arr[row[3] - 1],
    arr[row[4] - 1],
  ];
  return out.join('');
}

function getTransition(scene, flags) {
  const digits = (flags || []).map((n) => String(Math.max(0, Math.min(9, Number(n) || 0)))).join('').padEnd(9, '0').slice(0, 9);
  const exact = TRANSITIONS[`${scene}:${digits}`];
  if (exact) return exact;
  // Scene browser / Load can start mid-story with flags that are not on a
  // reachable path; every scene has a deterministic zero-flag transition.
  return TRANSITIONS[`${scene}:000000000`] || null;
}

// ── Persistence ─────────────────────────────────────────────────────────────
function loadSavedGame() {
  try {
    const g = JSON.parse(localStorage.getItem(STORE_GAME) || 'null');
    if (!g || !g.scene || !sceneInfo(g.scene)) return null;
    const flags = Array.isArray(g.flags) ? g.flags.slice(0, 9).map((n) => Math.max(0, Math.min(9, Number(n) || 0))) : [];
    while (flags.length < 9) flags.push(0);
    const sel = g.select && Array.isArray(g.select.branchAddr) ? g.select : null;
    return {
      scene: Number(g.scene),
      flags,
      number: g.number ? pad5(g.number) : null,
      t: Number.isFinite(g.t) && g.t >= 0 ? g.t : 0,
      duration: Number.isFinite(g.duration) ? g.duration : 0,
      select: sel,
      updatedAt: g.updatedAt || 0,
    };
  } catch (_) {}
  return null;
}

function serializeSelect(sel) {
  if (!sel) return null;
  return {
    request: sel.request,
    max: sel.max,
    cursel: sel.cursel,
    branchAddr: sel.branchAddr.slice(),
    sceneRem: sel.sceneRem,
    special: sel.special,
    flagsAfter: sel.flagsAfter ? sel.flagsAfter.slice() : null,
    password: sel.password,
  };
}

function clearSavedGame() {
  try { localStorage.removeItem(STORE_GAME); } catch (_) {}
}

function loadProgress() {
  const g = loadSavedGame();
  if (g && g.number) return g;
  try {
    const p = JSON.parse(localStorage.getItem(STORE_PROGRESS) || 'null');
    if (p && p.number && Number.isFinite(p.t) && p.t >= 0) {
      const scene = p.scene || sceneForClip(parseInt(p.number, 10) || 0) || 100;
      return { ...p, scene, flags: [0, 0, 0, 0, 0, 0, 0, 0, 0], select: null };
    }
  } catch (_) {}
  return null;
}

function saveProgress() {
  if (!state.track || !state.video) return;
  const v = state.video;
  const t = v.currentTime || 0;
  if (!Number.isFinite(t)) return;
  const d = getDuration();
  if (state.game.active && sceneInfo(state.game.scene)) {
    const pending = state.game.select;
    // While waiting on a selection, keep the exact selection state so a
    // reload restores the branch prompt instead of skipping it.
    let savedT = t;
    if (pending) savedT = Math.min(t, d || t);
    else if (v.ended || (d > 0 && t >= d - 0.05)) savedT = 0;
    try {
      localStorage.setItem(STORE_GAME, JSON.stringify({
        scene: state.game.scene,
        flags: state.game.flags.slice(),
        number: state.track.number,
        t: savedT,
        duration: d || state.track.duration,
        select: serializeSelect(pending),
        updatedAt: Date.now(),
      }));
    } catch (_) {}
    try {
      localStorage.setItem(STORE_PROGRESS, JSON.stringify({
        number: state.track.number,
        clip: state.track.clip,
        t: savedT,
        duration: d || state.track.duration,
        updatedAt: Date.now(),
      }));
    } catch (_) {}
    return;
  }
  if (v.ended || (d > 0 && t >= d - 0.6)) {
    localStorage.removeItem(STORE_PROGRESS);
    return;
  }
  try {
    localStorage.setItem(STORE_PROGRESS, JSON.stringify({
      number: state.track.number,
      clip: state.track.clip,
      t,
      duration: d || state.track.duration,
      updatedAt: Date.now(),
    }));
  } catch (_) {}
}

function clearProgress() {
  try { localStorage.removeItem(STORE_PROGRESS); } catch (_) {}
  clearSavedGame();
}

function loadBookmarks() {
  try {
    const b = JSON.parse(localStorage.getItem(STORE_BOOKMARKS) || '[]');
    if (Array.isArray(b)) {
      return b.filter((x) => x && x.number && Number.isFinite(x.t)).map((x) => ({
        id: x.id || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        number: pad5(x.number),
        clip: x.clip || '',
        t: x.t,
        createdAt: x.createdAt || Date.now(),
      }));
    }
  } catch (_) {}
  return [];
}

function saveBookmarks() {
  try { localStorage.setItem(STORE_BOOKMARKS, JSON.stringify(state.bookmarks)); } catch (_) {}
}

function normalizeRotation(deg) {
  const rounded = Math.round((Number(deg) || 0) / 90) * 90;
  return ((rounded % 360) + 360) % 360;
}

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_SETTINGS) || 'null');
    if (s) {
      if (Number.isFinite(s.volume)) state.volume = Math.max(0, Math.min(1, s.volume));
      if (typeof s.muted === 'boolean') state.muted = s.muted;
      if (Number.isFinite(s.rotation)) state.rotation = normalizeRotation(s.rotation);
    }
  } catch (_) {}
}

function saveSettings() {
  try {
    localStorage.setItem(STORE_SETTINGS, JSON.stringify({
      volume: state.volume,
      muted: state.muted,
      rotation: normalizeRotation(state.rotation),
    }));
  } catch (_) {}
}

function applyRotation() {
  const stage = $('player-stage');
  if (stage) {
    stage.classList.toggle('rot90', state.rotation === 90);
    stage.classList.toggle('rot180', state.rotation === 180);
    stage.classList.toggle('rot270', state.rotation === 270);
  }
  const btn = $('rotationBtn');
  if (btn) {
    btn.title = `Rotate screen (current ${state.rotation}°) (R)`;
    btn.setAttribute('aria-label', `Rotate screen, currently ${state.rotation} degrees`);
  }
}

function rotateScreen() {
  state.rotation = normalizeRotation(state.rotation + 90);
  saveSettings();
  applyRotation();
}

// ── Modals & screens ────────────────────────────────────────────────────────
function openModal(id) {
  const el = $(id);
  if (!el) return;
  el.classList.add('open');
}

function closeModal(id) {
  const el = $(id);
  if (el) el.classList.remove('open');
}

function closeAllModals() {
  document.querySelectorAll('.modal.open').forEach((m) => m.classList.remove('open'));
}

function anyModalOpen() {
  return document.querySelector('.modal.open');
}

function closeTopModal() {
  const open = document.querySelectorAll('.modal.open');
  if (open.length) open[open.length - 1].classList.remove('open');
}

function showScreen(name) {
  state.screen = name;
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === name));
  document.body.dataset.screen = name;
  if (name !== 'title') stopTitleVideo();
  if (name === 'title') {
    setupTitleVideo();
    startTitleVideo();
  }
  if (name !== 'player') {
    clearTimeout(state.idleTimer);
    $('player').classList.remove('idle');
  }
}

// ── Title screen ────────────────────────────────────────────────────────────
// The original playlist's first entry (clip 00001) is the 14 s startup warning
// video, not the pink title backdrop; the title screen itself uses the real
// JA100000 TEX_TITLE_BG art, so the <video> layer stays disabled here.
function setupTitleVideo() {}

function startTitleVideo() {}

function stopTitleVideo() {}

function renderTitle() {
  const c = state.catalog;
  const avail = availableTracks().length;
  $('title-bg').src = rcoUrl('JA100000', 'TEX_TITLE_BG') || '';
  applyTexButton($('btn-start'), 'JA100000', ['TEX_TITLE_START1', 'TEX_TITLE_START2', 'TEX_TITLE_START3'], 'START');
  applyTexButton($('btn-load'), 'JA100000', ['TEX_TITLE_LOAD1', 'TEX_TITLE_LOAD2', 'TEX_TITLE_LOAD3'], 'LOAD');
  applyTexButton($('btn-extra'), 'JA100000', ['TEX_TITLE_EXTRA1', 'TEX_TITLE_EXTRA2', 'TEX_TITLE_EXTRA3'], 'EXTRA');
  $('title-footer').textContent = `${c.disc.title} · ${avail} playable clips · ${state.store ? state.store.modeLabel() : ''}`;
  $('title-heading').textContent = c.disc.title;

  // Resume modal art from JA100000 page_Resume.
  setImg($('resume-bg'), 'JA100000', 'TEX_RESUME_BG');
  setImg($('resume-msg'), 'JA100000', 'TEX_RESUME_MSG');
  applyTexButton($('resume-yes'), 'JA100000', ['TEX_RESUME_YES1', 'TEX_RESUME_YES2', 'TEX_RESUME_YES3'], 'YES');
  applyTexButton($('resume-no'), 'JA100000', ['TEX_RESUME_NO1', 'TEX_RESUME_NO2', 'TEX_RESUME_NO3'], 'NO');
}

function onTitleStart() {
  unlockAudio();
  const p = loadProgress();
  const d = p ? (p.duration || 0) : 0;
  if (p && p.number && (p.select || (p.t > 1 && (!d || p.t < d - 1)))) {
    state.pendingResume = p;
    const msg = $('resume-info');
    msg.textContent = `Scene ${pad5(p.number)} · ${fmtTime(p.t)} / ${fmtTime(d)}`;
    openModal('resume-modal');
    return;
  }
  startFreshGame();
}

function onTitleLoad() {
  const p = loadProgress();
  const number = p && p.number ? p.number : pad5(state.catalog.startClip || 3);
  setReelsFromNumber(number);
  state.selectedReel = 5;
  state.loadMsg = 1;
  updateLoadMsg();
  renderLoad();
  showScreen('load');
}

// ── Scene browser ───────────────────────────────────────────────────────────
function renderScenes() {
  const grid = $('scene-grid');
  const c = state.catalog;
  const filter = state.sceneFilter;
  grid.innerHTML = '';
  $('scenes-title').textContent = filter === 'bookmarks' ? 'BOOKMARKS' : 'SCENE SELECT';
  const avail = availableTracks().length;
  $('scenes-sub').textContent = `${c.tracks.length} playlist entries · ${avail} clips extracted · click a scene to play`;

  const addEmpty = (text) => {
    const div = document.createElement('div');
    div.className = 'empty-note';
    div.textContent = text;
    grid.appendChild(div);
  };

  if (filter === 'bookmarks') {
    if (!state.bookmarks.length) {
      addEmpty('No bookmarks yet. Play a scene and press ★ (or B) to save a moment here.');
      return;
    }
    const sorted = state.bookmarks.slice().sort((a, b) => b.createdAt - a.createdAt);
    for (const bm of sorted) {
      const track = findTrack(bm.number);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'scene-card';
      card.dataset.number = bm.number;
      card.dataset.time = String(bm.t);
      card.dataset.bookmark = bm.id;
      if (track && !track.available) card.classList.add('unavailable');
      card.innerHTML = `
        <button class="del-bm" data-del="${esc(bm.id)}" title="Remove bookmark" aria-label="Remove bookmark">✕</button>
        <div class="num">★ ${esc(bm.number)}</div>
        <div class="meta"><span class="tag">BOOKMARK</span><span>${esc(fmtTime(bm.t))}</span></div>
        <div class="name">${track ? esc(track.name || 'Scene ' + track.number) : 'Scene not extracted'}</div>
        <div class="sub"><span>${track ? esc(fmtTime(track.duration)) : '—'}</span><span>${track && track.available ? 'Play' : 'Not extracted'}</span></div>`;
      grid.appendChild(card);
    }
    return;
  }

  for (const t of c.tracks) {
    const isFeature = !t.placeholder && t.duration >= 180;
    if (filter === 'feature' && !isFeature) continue;
    if (filter === 'short' && (t.placeholder || isFeature)) continue;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'scene-card';
    card.dataset.number = t.number;
    const playable = t.available && !t.placeholder;
    if (!playable) card.classList.add('unavailable');
    if (state.track && state.track.number === t.number && state.screen === 'player') card.classList.add('current');
    const isStart = pad5(t.number) === pad5(c.startClip || 3);
    const tags = [];
    if (isStart) tags.push('<span class="tag start">START</span>');
    if (t.placeholder) tags.push('<span class="tag alt">CONTROL</span>');
    else if (isFeature) tags.push('<span class="tag">FEATURE</span>');
    else tags.push('<span class="tag alt">SHORT</span>');
    if (t.chapters && t.chapters.length > 1) tags.push(`<span class="tag alt">${t.chapters.length} CH</span>`);
    if (!playable) tags.push('<span class="tag alt">NOT EXTRACTED</span>');
    const pct = t.available ? 100 : 0;
    card.innerHTML = `
      <div class="num">${esc(t.number)}</div>
      <div class="meta">${tags.join('')}</div>
      <div class="name">${esc(t.name || (t.placeholder ? 'Playlist control entry' : 'Scene ' + t.number))}</div>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <div class="sub"><span>${esc(fmtTime(t.duration))}</span><span>${playable ? 'Ready' : t.placeholder ? 'Control' : 'Run extract'}</span></div>`;
    grid.appendChild(card);
  }
  if (!grid.children.length) addEmpty('No scenes match this filter.');
}

// ── Load / reel screen (JA100002 page_Load_Main) ────────────────────────────
const REEL_X = [-355, -250, -145, -40, 65, 170];
const REEL_Y = -61;
const REEL_W = 75;
const REEL_H = 159;

function pctLeft(x, w) { return ((427 + x - w / 2) / 854 * 100).toFixed(3) + '%'; }
function pctTop(y, h) { return ((240 - (y + h / 2)) / 480 * 100).toFixed(3) + '%'; }

function setupLoadArt() {
  setImg($('load-bg-a'), 'JA100002', 'TEX_LOAD_BG_A');
  setImg($('load-bg-b'), 'JA100002', 'TEX_LOAD_BG_B');
  applyTexButton($('load-up'), 'JA100002', ['TEX_LOAD_UP1', 'TEX_LOAD_UP2'], '▲');
  applyTexButton($('load-down'), 'JA100002', ['TEX_LOAD_DOWN1', 'TEX_LOAD_DOWN2'], '▼');
  applyTexButton($('load-ok'), 'JA100002', ['TEX_LOAD_OK1', 'TEX_LOAD_OK2', 'TEX_LOAD_OK3'], 'OK');
  applyTexButton($('load-back'), 'JA100002', ['TEX_LOAD_BACK1', 'TEX_LOAD_BACK2', 'TEX_LOAD_BACK3'], 'BACK');
  updateLoadMsg();
}

function updateLoadMsg() {
  const n = state.loadMsg === 2 ? 2 : 1;
  setImg($('load-msg-a'), 'JA100002', `TEX_LOAD_MSG${n}_A`);
  setImg($('load-msg-b'), 'JA100002', `TEX_LOAD_MSG${n}_B`);
}

function setReelsFromNumber(number) {
  const s = String(Math.max(0, parseInt(number, 10) || 0) % 1000000).padStart(6, '0').slice(-6);
  state.reels = s.split('').map(Number);
}

function renderLoad() {
  renderLoadReels();
  renderLoadBookmarks();
  $('load-hint').textContent = 'LOAD — pick a scene number with the reels · ▲▼ / ↑↓ change digit · OK loads · BACK returns';
}

function renderLoadReels() {
  const wrap = $('load-reels');
  wrap.innerHTML = '';
  for (let i = 0; i < 6; i++) {
    const slot = document.createElement('button');
    slot.type = 'button';
    slot.className = 'reel-slot' + (i === state.selectedReel ? ' selected' : '');
    slot.dataset.index = String(i);
    slot.setAttribute('aria-label', `Reel ${i + 1} digit ${state.reels[i]}`);
    slot.style.left = pctLeft(REEL_X[i], REEL_W);
    slot.style.top = pctTop(REEL_Y, REEL_H);
    slot.style.width = (REEL_W / 854 * 100).toFixed(3) + '%';
    slot.style.height = (REEL_H / 480 * 100).toFixed(3) + '%';
    const img = document.createElement('img');
    const url = rcoUrl('JA100002', `TEX_LOAD_REEL${state.reels[i]}`);
    if (url) img.src = url;
    img.alt = String(state.reels[i]);
    img.draggable = false;
    slot.appendChild(img);
    wrap.appendChild(slot);
  }
}

function updateLoadReels() {
  document.querySelectorAll('#load-reels .reel-slot').forEach((slot) => {
    const i = Number(slot.dataset.index);
    slot.classList.toggle('selected', i === state.selectedReel);
    const img = slot.querySelector('img');
    const url = rcoUrl('JA100002', `TEX_LOAD_REEL${state.reels[i]}`);
    if (img && url) img.src = url;
    slot.setAttribute('aria-label', `Reel ${i + 1} digit ${state.reels[i]}`);
  });
}

function renderLoadBookmarks() {
  const wrap = $('load-bookmarks');
  wrap.innerHTML = '';
  const p = loadProgress();
  if (p && p.number) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'bm-chip';
    chip.dataset.resume = '1';
    chip.textContent = `▶ Resume ${esc(pad5(p.number))} @ ${fmtTime(p.t)}`;
    wrap.appendChild(chip);
  }
  if (!state.bookmarks.length) {
    const empty = document.createElement('span');
    empty.className = 'bm-empty';
    empty.textContent = state.bookmarks.length ? '' : 'No bookmarks yet — press ★ in the player to pin a moment.';
    wrap.appendChild(empty);
    return;
  }
  for (const bm of state.bookmarks.slice().sort((a, b) => b.createdAt - a.createdAt)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'bm-chip';
    chip.dataset.number = bm.number;
    chip.dataset.time = String(bm.t);
    chip.textContent = `★ ${bm.number} · ${fmtTime(bm.t)}`;
    wrap.appendChild(chip);
  }
}

function changeReelDigit(idx, delta) {
  if (idx < 0 || idx > 5) return;
  state.selectedReel = idx;
  state.reels[idx] = (state.reels[idx] + delta + 10) % 10;
  state.loadMsg = 1;
  updateLoadMsg();
  updateLoadReels();
}

function onLoadOk() {
  const num = parseInt(state.reels.join(''), 10);
  const numStr = pad5(num);
  const track = state.catalog.tracks.find((t) => !t.placeholder && parseInt(t.number, 10) === num);
  if (track && track.available) {
    startFromClip(track.number, { time: 0 });
    return;
  }
  state.loadMsg = 2;
  updateLoadMsg();
  const stage = $('load-stage');
  stage.classList.remove('error');
  void stage.offsetWidth;
  stage.classList.add('error');
  if (track) {
    toast(`Scene ${numStr} is not extracted yet — run: node build/extract.mjs --clips all`, 3600);
  } else {
    toast(`Scene ${numStr} does not exist on this disc`, 2800);
  }
}

function onLoadBack() {
  saveProgress();
  showScreen('title');
}

// ── Disc / password & weblink (JA100001) ────────────────────────────────────
function setupDiscArt() {
  setImg($('disc-bg'), 'JA100001', 'TEX_PW_DISKCHANGE_BG');
  setImg($('disc-msg'), 'JA100001', 'TEX_PW_DISC_ALL_CLEAR');
  setImg($('disc-qr'), 'JA100001', 'TEX_PW_QRCORD');
  setImg($('web-bg'), 'JA100001', 'TEX_PW_WEBLINK_BG');
  setImg($('web-msg'), 'JA100001', 'TEX_PW_WEBLINK_MSG');
  applyTexButton($('web-yes'), 'JA100001', ['TEX_PW_WEBLINK_YES0', 'TEX_PW_WEBLINK_YES1', 'TEX_PW_WEBLINK_YES2'], 'YES');
  applyTexButton($('web-no'), 'JA100001', ['TEX_PW_WEBLINK_NO0', 'TEX_PW_WEBLINK_NO1', 'TEX_PW_WEBLINK_NO2'], 'NO');
  $('web-url').textContent = 'http://www.mediaclip.jp/UMD-PG/PLCE-0002';
}

function renderPw() {
  const wrap = $('disc-digits');
  wrap.innerHTML = '';
  state.pw.forEach((d, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'disc-digit';
    btn.dataset.index = String(i);
    btn.setAttribute('aria-label', `Password digit ${i + 1}: ${d} (click to change)`);
    const img = document.createElement('img');
    img.src = rcoUrl('JA100001', `TEX_PW_NUM_${d}`) || '';
    img.alt = String(d);
    img.draggable = false;
    btn.appendChild(img);
    wrap.appendChild(btn);
  });
}

function openDiscModal() {
  renderPw();
  openModal('disc-modal');
}

function openWeblinkModal() {
  openModal('weblink-modal');
}

// ── About ───────────────────────────────────────────────────────────────────
function renderAbout() {
  const c = state.catalog;
  const avail = availableTracks().length;
  const rcoStats = Object.entries(c.rco).map(([name, r]) => {
    const textures = r.imageCount ?? Object.keys(r.images).length;
    const objects = r.objectCount ?? r.pages.reduce((n, p) => n + p.items.length, 0);
    const scenes = r.pageCount ?? r.pages.length;
    return `<li><code>${esc(name)}.RCO</code> — ${textures} textures, ${objects} objects, ${scenes} pages</li>`;
  }).join('');
  $('about-body').innerHTML = `
    <p>This is a browser/PWA port of the UMD Video disc menu and player for
       <b>${esc(c.disc.title)}</b>. The original disc's RCO menu resources, VSMX
       script flow, playlist markers and ATRAC3+ audio are reused through a
       reverse-engineered loader based on UMDPlay.</p>
    <div class="about-stats">
      <div class="stat"><b>${c.tracks.length}</b><span>Playlist entries</span></div>
      <div class="stat"><b>${avail}</b><span>Clips extracted</span></div>
      <div class="stat"><b>${c.tracks.filter((t) => !t.placeholder && t.duration >= 180).length}</b><span>Feature scenes</span></div>
      <div class="stat"><b>${esc(c.generatedAt.slice(0, 10))}</b><span>Catalog generated</span></div>
    </div>
    <h3>Disc resources</h3>
    <ul>${rcoStats}</ul>
    <h3>How it works</h3>
    <p><b>Video:</b> stream-copied from each <code>NNNNN.MPS</code> stream into an H.264 MP4 container
       (the disc's ATRAC3+ audio is demuxed separately).</p>
    <p><b>Audio:</b> raw ATRAC3+ frames in <code>.at3p</code> are decoded by the C++ core
       (<code>core/src/atrac3p*</code>, derived from UMDPlay) compiled to
       <code>wasm/knj_atrac.wasm</code> and scheduled through WebAudio against the silent video element.</p>
    <p><b>Menus:</b> textures and object geometry come from <code>JA100000.RCO</code> (title/resume),
       <code>JA100001.RCO</code> (password/disc/web), <code>JA100002.RCO</code> (load reels).</p>
    <h3>Build from your own ISO</h3>
    <p>No copyrighted disc data is committed to the repository. Run:</p>
    <pre><code>bash build/build-core.sh
node build/extract.mjs --clips all</code></pre>
    <p>Then serve <code>docs/</code> over HTTP(S) (for example <code>node build/serve.mjs --port 8080 --dir docs</code>)
       or deploy it to any static host / GitHub Pages.</p>
    <h3>Disc data source</h3>
    <p>Current source: <b>${esc(state.store ? state.store.modeLabel() : 'app files')}</b>.
       The ISO and extracted resources are never shipped with the app; you can copy them into OPFS,
       read them from a folder on disk, or load them from a CORS-enabled HTTP server on your LAN.</p>
    <p><button type="button" class="ghost-btn dark" data-source-change="1">Change disc data source…</button></p>
    <h3>Credits &amp; licenses</h3>
    <p>RCO/playlist/ATRAC3+ reverse engineering and decoder derived from
       <a href="https://github.com/umdplay/umdplay" target="_blank" rel="noopener">UMDPlay</a>
       (GPL-2.0 / LGPL-2.1 components). This project is GPL-3.0-or-later; see
       <code>LICENSE</code> and <code>third_party/umdplay/</code> for notices.
       All original game content remains © its respective rights holders.</p>`;
}

// ── Player ──────────────────────────────────────────────────────────────────
let sharedCtx = null;
function getAudioContext() {
  if (!sharedCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    sharedCtx = new AC();
  }
  if (sharedCtx.state === 'suspended') sharedCtx.resume().catch(() => {});
  return sharedCtx;
}

// Must be called synchronously inside a user gesture handler so WebAudio is
// unlocked before any await (fetch/metadata/wasm) can outlive the gesture.
function unlockAudio() {
  const ctx = getAudioContext();
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

function ensureWasm() {
  if (!state.wasmPromise) {
    state.wasmPromise = (async () => {
      const url = await state.store.fileUrl(state.catalog.wasm);
      return loadAtracWasm(url);
    })().catch((err) => {
      state.wasmPromise = null;
      throw err;
    });
  }
  return state.wasmPromise;
}

function waitForEvent(el, event, timeoutMs, errorEvents = ['error', 'abort']) {
  return new Promise((resolve, reject) => {
    let timer = 0;
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener(event, onOk);
      errorEvents.forEach((ev) => el.removeEventListener(ev, onErr));
    };
    const onOk = () => { cleanup(); resolve(); };
    const onErr = () => { cleanup(); reject(new Error(`media ${errorEvents[0]}`)); };
    el.addEventListener(event, onOk);
    errorEvents.forEach((ev) => el.addEventListener(ev, onErr));
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
  });
}

function setLoading(show, text) {
  const el = $('player-loading');
  if (text) $('player-loading-text').textContent = text;
  el.classList.toggle('show', !!show);
}

function setAudioBadge(kind, text) {
  const el = $('pl-audio-badge');
  if (!el) return;
  el.className = 'audio-badge' + (kind === 'ok' ? '' : ' fallback');
  if (kind === 'loading') el.textContent = 'Loading audio…';
  else if (kind === 'ok') el.textContent = text || 'ATRAC3+ wasm';
  else if (kind === 'error') el.textContent = 'audio error';
  else el.textContent = 'no audio';
}

function updatePlayerHeader(track) {
  $('pl-clipno').textContent = `SCENE ${track.number}`;
  const meta = [track.name, fmtTime(track.duration), `${track.chapters.length} chapter${track.chapters.length === 1 ? '' : 's'}`].filter(Boolean);
  $('pl-clipname').textContent = meta.join(' · ');
}

function updatePlayButton() {
  const playing = state.video && !state.video.paused && !state.video.ended;
  const btn = $('pl-play');
  if (btn) btn.textContent = playing ? '❚❚' : '▶';
  const screen = $('player');
  if (screen) {
    screen.classList.toggle('paused', !playing);
    screen.classList.toggle('playing', playing);
  }
}

function updateSeekDuration(duration) {
  if (!state.track) return;
  const d = duration && Number.isFinite(duration) && duration > 0 ? duration : (state.track.duration || 0);
  const markers = $('seek-markers');
  markers.innerHTML = '';
  const chapters = state.track.chapters || [];
  for (let i = 0; i < chapters.length; i++) {
    const t = chapters[i].t;
    if (!(t > 0 && t < d)) continue;
    const mark = document.createElement('i');
    mark.style.left = (t / d * 100).toFixed(3) + '%';
    markers.appendChild(mark);
  }
  updateSeekUI();
}

function updateSeekUI() {
  if (!state.track || !state.video) return;
  const d = getDuration();
  const t = state.video.currentTime || 0;
  const ratio = d > 0 ? Math.max(0, Math.min(1, t / d)) : 0;
  $('seek-played').style.width = (ratio * 100).toFixed(3) + '%';
  if (!state.seeking) $('seek').value = String(Math.round(ratio * 10000));
  // Video buffer (for faststart progressive MP4 this is a decent hint).
  try {
    const buf = state.video.buffered;
    if (buf && buf.length && d > 0) {
      const end = buf.end(buf.length - 1);
      $('seek-buffer').style.width = Math.min(100, end / d * 100).toFixed(3) + '%';
    }
  } catch (_) {}
  $('pl-time').textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
  const bmBtn = $('pl-bookmark');
  if (bmBtn) {
    const here = state.bookmarks.some((b) => b.number === state.track.number && Math.abs(b.t - t) < 2.5);
    bmBtn.classList.toggle('active', here);
  }
  updateChapterHighlight(t);
}

function chapterIndexAt(t) {
  const ch = state.track?.chapters || [];
  let idx = 0;
  for (let i = 0; i < ch.length; i++) {
    if (ch[i].t <= t + 0.05) idx = i;
    else break;
  }
  return idx;
}

function updateChapterHighlight(t) {
  if (!state.track) return;
  const idx = chapterIndexAt(t);
  if (idx === state.chapterIndex) return;
  state.chapterIndex = idx;
  document.querySelectorAll('#side-body .chapter-item[data-chapter]').forEach((el) => {
    el.classList.toggle('current', Number(el.dataset.chapter) === idx);
  });
}

function scheduleIdle() {
  clearTimeout(state.idleTimer);
  const screen = $('player');
  screen.classList.remove('idle');
  if (state.screen !== 'player') return;
  if (!state.video || state.video.paused || state.video.ended) return;
  if (screen.classList.contains('panel-open') || $('end-overlay').classList.contains('show')) return;
  state.idleTimer = setTimeout(() => screen.classList.add('idle'), 2800);
}

function startProgressTimer() {
  if (state.progressTimer) clearInterval(state.progressTimer);
  state.progressTimer = setInterval(() => {
    if (state.screen === 'player' && state.track) saveProgress();
  }, 500);
}

// ── Interactive selection window (JA100001 page_SelectWindow) ───────────────
// Cxywh values from SelectObjXYWH: [posXL, posXR, posY] in the disc's
// 854x480 design space centred on (0,0) with positive Y upward.
const SELECT_XYWH = [
  [-139, 139, 101], [-139, 139, 41], [0, 0, 0], [0, 0, 0], [0, 0, 0],
  [-139, 139, 130], [-139, 139, 70], [-139, 139, 10], [0, 0, 0], [0, 0, 0],
  [-160, 0, 94], [161, 0, 94], [-160, 0, -102], [161, 0, -102], [0, 0, 0],
  [-290, 139, -6], [-146, 139, -6], [0, 139, -6], [146, 139, -6], [291, 139, -6],
];

function styleDesignRect(el, x, y, w, h) {
  el.style.left = pctLeft(x, w);
  el.style.top = pctTop(y, h);
  el.style.width = (w / 854 * 100).toFixed(3) + '%';
  el.style.height = (h / 480 * 100).toFixed(3) + '%';
}

function renderSelectFrames() {
  const sel = state.game.select;
  const frames = $('select-frames');
  const pw = $('select-password');
  if (!frames || !pw) return;
  frames.innerHTML = '';
  pw.innerHTML = '';
  if (!sel) return;
  const rect = SELECT_XYWH[(sel.max - 2) * 5 + sel.cursel] || [0, 0, 0];
  const [posXL, posXR, posY] = rect;
  const addFrame = (tex, x, y, w, h) => {
    const url = rcoUrl('JA100001', tex);
    if (!url) return;
    const img = document.createElement('img');
    img.className = 'sel-frame';
    img.src = url;
    img.alt = '';
    img.draggable = false;
    styleDesignRect(img, x, y, w, h);
    frames.appendChild(img);
  };
  if (sel.max === 2 || sel.max === 3) {
    addFrame('TEX_SELECT_02L', posXL, posY, 278, 43);
    addFrame('TEX_SELECT_02R', posXR, posY, 278, 43);
  } else if (sel.max === 4) {
    addFrame('TEX_SELECT_04L', posXL, posY, 300, 184);
  } else if (sel.max === 5) {
    addFrame('TEX_SELECT_05L', posXL, posY, 128, 360);
  }
  // SelectBox_Disp skips the password digits only for scene 209.
  if (sel.sceneRem !== 209) {
    const passwd = sel.password || makePassword(sel.sceneRem, state.game.flags) || '000000';
    for (let i = 0; i < 6; i++) {
      const digit = passwd.charAt(i) || '0';
      const url = rcoUrl('JA100001', `TEX_PW_NUM_${digit}`);
      if (!url) continue;
      const img = document.createElement('img');
      img.className = 'sel-pw';
      img.src = url;
      img.alt = '';
      img.draggable = false;
      styleDesignRect(img, 140 + i * 40, -200, 31, 32);
      pw.appendChild(img);
    }
  }
}

function renderSelectChoices() {
  const sel = state.game.select;
  const wrap = $('select-choices');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!sel) return;
  for (let i = 0; i < sel.max; i++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sel-choice';
    btn.dataset.index = String(i);
    btn.tabIndex = -1;
    btn.setAttribute('aria-label', `Choice ${i + 1}`);
    const [posXL, posXR, posY] = SELECT_XYWH[(sel.max - 2) * 5 + i] || [0, 0, 0];
    if (sel.max <= 3) styleDesignRect(btn, 0, posY, 560, 56);
    else if (sel.max === 4) styleDesignRect(btn, posXL, posY, 300, 184);
    else styleDesignRect(btn, posXL, posY, 128, 360);
    wrap.appendChild(btn);
  }
}

function showSelect(sel) {
  state.game.select = sel;
  const overlay = $('select-overlay');
  if (overlay) overlay.hidden = false;
  const screen = $('player');
  if (screen) screen.classList.add('selecting');
  renderSelectFrames();
  renderSelectChoices();
  saveProgress();
}

function hideSelect() {
  state.game.select = null;
  const overlay = $('select-overlay');
  if (overlay) overlay.hidden = true;
  const frames = $('select-frames');
  const pw = $('select-password');
  const choices = $('select-choices');
  if (frames) frames.innerHTML = '';
  if (pw) pw.innerHTML = '';
  if (choices) choices.innerHTML = '';
  const screen = $('player');
  if (screen) screen.classList.remove('selecting');
}

function updateSelectFocus(cursel) {
  const sel = state.game.select;
  if (!sel) return;
  const max = sel.max || 1;
  sel.cursel = ((cursel % max) + max) % max;
  renderSelectFrames();
  saveProgress();
}

function moveSelectFocus(dir) {
  const sel = state.game.select;
  if (!sel) return;
  const max = sel.max;
  let c = sel.cursel;
  if (dir === 'up') {
    if (max === 4) c ^= 2;
    else if (max === 5) { /* no-op */ }
    else c = (c + max - 1) % max;
  } else if (dir === 'down') {
    if (max === 4) c ^= 2;
    else if (max === 5) { /* no-op */ }
    else c = (c + 1) % max;
  } else if (dir === 'left') {
    if (max === 4) c ^= 1;
    else if (max === 5) c = (c + 4) % 5;
  } else if (dir === 'right') {
    if (max === 4) c ^= 1;
    else if (max === 5) c = (c + 1) % 5;
  }
  if (c !== sel.cursel) updateSelectFocus(c);
}

function confirmSelectChoice(index) {
  const sel = state.game.select;
  if (!sel) return;
  if (Number.isInteger(index)) sel.cursel = index;
  const target = sel.branchAddr[sel.cursel];
  if (target == null) return;
  const flags = state.game.flags.slice();
  playScene(target, { time: 0, flags });
}

// Marker helpers (catalog marker times are relative to the playlist entry).
function markerRelTime(m) {
  return Math.max(0, m.seconds - (state.track?.start || 0));
}

function specialMarkTime() {
  if (!state.track) return null;
  const m = (state.track.markers || []).find((x) => x.flag === 16 && String(x.name || '').toLowerCase() === 'mark');
  return m ? markerRelTime(m) : null;
}

function specialLoopRegion() {
  if (!state.track) return null;
  const ms = state.track.markers || [];
  const find = (name) => {
    const m = ms.find((x) => x.flag === 5 && String(x.name || '').toLowerCase() === name);
    return m ? markerRelTime(m) : null;
  };
  let a = find('loops');
  let b = find('loope');
  if (a != null && b != null && b > a) return { start: a, end: b };
  const f5 = ms.filter((x) => x.flag === 5).map(markerRelTime).sort((x, y) => x - y);
  if (f5.length >= 3 && f5[2] > f5[1]) return { start: f5[1], end: f5[2] };
  return null;
}

function enterSpecialSelect(scene, special) {
  const tr = getTransition(scene, state.game.flags);
  if (!tr || !tr[1]) return;
  state.game.flags = tr[3].slice();
  const sel = {
    request: tr[1],
    max: tr[1],
    cursel: 0,
    branchAddr: tr[2].slice(),
    sceneRem: scene,
    special,
    flagsAfter: state.game.flags.slice(),
    password: makePassword(scene, state.game.flags),
  };
  showSelect(sel);
}

function gameTick(t) {
  if (state.screen !== 'player' || !state.track || !state.game.active) return;
  const scene = state.game.scene;
  const special = isSpecialSelectPage(scene);
  if (special && !state.game.markTriggered) {
    const mt = specialMarkTime();
    if (mt != null && t + 0.005 >= mt) {
      state.game.markTriggered = true;
      enterSpecialSelect(scene, special);
    }
  }
  if (state.game.select && state.game.select.special) {
    const loop = specialLoopRegion();
    const v = state.video;
    if (loop && v && !v.paused) {
      if (v.ended || t >= loop.end) {
        try { v.currentTime = loop.start; } catch (_) {}
        updateSeekUI();
      }
    }
  }
}

function startGameTicker() {
  stopGameTicker();
  const step = () => {
    state.gameRaf = 0;
    if (state.screen !== 'player' || !state.track) return;
    gameTick(state.video?.currentTime || 0);
    state.gameRaf = requestAnimationFrame(step);
  };
  state.gameRaf = requestAnimationFrame(step);
}

function stopGameTicker() {
  if (state.gameRaf) cancelAnimationFrame(state.gameRaf);
  state.gameRaf = 0;
}

async function playScene(scene, { time = 0, flags = null, restoreSelect = null } = {}) {
  const sceneNo = Number(scene);
  const info = sceneInfo(sceneNo);
  if (!info) {
    toast(`Scene ${sceneNo} is not in SceneControl`, 2200);
    return;
  }
  const track = findTrack(info.clip);
  if (!track || !track.available) {
    toast(`Scene ${sceneNo} clip ${pad5(info.clip)} is not extracted yet — run: node build/extract.mjs --clips all`, 3600);
    return;
  }
  // Persist the previous scene (including any pending selection) first.
  saveProgress();
  hideSelect();
  state.game.active = true;
  state.game.scene = sceneNo;
  if (flags) {
    const f = flags.slice(0, 9).map((n) => Math.max(0, Math.min(9, Number(n) || 0)));
    while (f.length < 9) f.push(0);
    state.game.flags = f;
  } else {
    if (!Array.isArray(state.game.flags) || state.game.flags.length !== 9) {
      state.game.flags = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    }
  }
  state.game.select = null;
  state.game.pendingRestoreSelect = restoreSelect ? serializeSelect(restoreSelect) : null;
  state.game.markTriggered = !!(restoreSelect && restoreSelect.special);
  return playTrack(track.number, {
    time,
    flowScene: sceneNo,
    allowPlaceholder: true,
    skipSaveOld: true,
  });
}

function startFreshGame() {
  clearProgress();
  state.game.active = true;
  state.game.scene = 100;
  state.game.flags = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  state.game.select = null;
  state.game.markTriggered = false;
  playScene(100, { time: 0, flags: [0, 0, 0, 0, 0, 0, 0, 0, 0] });
}

function startFromClip(number, { time = 0 } = {}) {
  const clip = parseInt(pad5(number), 10) || 0;
  const scene = sceneForClip(clip);
  if (scene == null) {
    toast(`Scene ${pad5(number)} not found on this disc`, 2200);
    return;
  }
  playScene(scene, { time, flags: [0, 0, 0, 0, 0, 0, 0, 0, 0] });
}

function resumeSavedGame(saved) {
  if (!saved) { startFreshGame(); return; }
  if (saved.scene && sceneInfo(saved.scene)) {
    playScene(saved.scene, {
      time: saved.t || 0,
      flags: saved.flags || [0, 0, 0, 0, 0, 0, 0, 0, 0],
      restoreSelect: saved.select || null,
    });
  } else {
    startFromClip(saved.number, { time: saved.t || 0 });
  }
}

function resolveFlowEnd() {
  const scene = state.game.scene;
  const pl = scenePlaylist(scene);
  if (pl != null && pl % 100 === 1) {
    // PlayListEnd: g_playListCount == 1 -> BackTitle
    state.game.active = false;
    leavePlayerToTitle();
    return;
  }
  const tr = getTransition(scene, state.game.flags);
  if (!tr) {
    showFallbackEnd();
    return;
  }
  const [nextScene, bc, branchAddr, flagsAfter] = tr;
  state.game.flags = flagsAfter.slice();
  if (!bc) {
    if (!sceneInfo(nextScene)) {
      showFallbackEnd();
      return;
    }
    playScene(nextScene, { time: 0, flags: state.game.flags });
    return;
  }
  const special = isSpecialSelectPage(scene);
  const sel = {
    request: bc,
    max: bc,
    cursel: 0,
    branchAddr: branchAddr.slice(),
    sceneRem: scene,
    special,
    flagsAfter: state.game.flags.slice(),
    password: makePassword(scene, state.game.flags),
  };
  state.game.markTriggered = true;
  showSelect(sel);
}

function showFallbackEnd() {
  clearTimeout(state.idleTimer);
  const screen = $('player');
  screen.classList.remove('idle', 'playing');
  screen.classList.add('paused');
  updatePlayButton();
  const next = nextAvailableTrack(state.track, +1);
  $('end-title').textContent = `Scene ${state.track.number}`;
  $('end-next').style.display = next ? '' : 'none';
  $('end-next-label').textContent = next ? `· ${next.number}` : '';
  $('end-overlay').classList.add('show');
}

async function playTrack(number, { time = 0, autoplay = true, flowScene = null, allowPlaceholder = false, skipSaveOld = false } = {}) {
  const track = findTrack(number);
  if (!track || (!allowPlaceholder && track.placeholder) || !track.available) {
    toast(track ? `Scene ${pad5(number)} is not extracted yet — run: node build/extract.mjs --clips all` : `Scene ${pad5(number)} not found`);
    return;
  }

  // Unlock WebAudio synchronously while the click/key gesture is active.
  unlockAudio();
  if (!skipSaveOld) saveProgress();
  if (state.engine) {
    try { state.engine.dispose(); } catch (_) {}
    state.engine = null;
  }
  if (state.progressTimer) { clearInterval(state.progressTimer); state.progressTimer = 0; }
  clearTimeout(state.idleTimer);
  stopGameTicker();
  closeAllModals();

  const token = ++state.playToken;
  state.track = track;
  state.audioError = null;
  state.chapterIndex = -1;
  state.seeking = false;
  state.progressTimer = 0;
  hideEndOverlay();
  stopTitleVideo();
  showScreen('player');
  const screen = $('player');
  screen.classList.remove('idle', 'panel-open');
  screen.classList.add('paused');
  updatePlayerHeader(track);
  $('seek-played').style.width = '0%';
  $('seek-buffer').style.width = '0%';
  $('seek').value = '0';
  $('pl-time').textContent = `0:00 / ${fmtTime(track.duration)}`;
  $('end-next').style.display = '';
  setAudioBadge('loading');
  setLoading(true, `Loading scene ${track.number} & ATRAC3+ audio…`);

  const video = state.video;
  video.muted = true;

  // Kick off audio load/decode in parallel with the video element.
  const audioPromise = (async () => {
    try {
      const ctx = getAudioContext();
      const [wasm, audioUrl] = await Promise.all([
        ensureWasm(),
        state.store.fileUrl(track.audio),
      ]);
      if (token !== state.playToken) return null;
      const engine = await AtracAudioEngine.fromWasm(wasm, audioUrl, {
        audioContext: ctx,
        sampleRate: state.catalog.audio.sampleRate,
        samplesPerFrame: state.catalog.audio.samplesPerFrame,
      });
      return { engine };
    } catch (err) {
      console.warn('[atrac] audio failed', err);
      return { error: err };
    }
  })();

  let videoUrl;
  try {
    videoUrl = await state.store.fileUrl(track.video);
  } catch (err) {
    console.error('[video] could not read clip', err);
    if (token !== state.playToken) return;
    setLoading(false);
    toast('Cannot read the clip file. Reconnect the disc folder from About → Change disc data source.', 4200);
    if (state.store.mode === 'handle') openSetupFromApp();
    return;
  }
  if (token !== state.playToken) return;
  video.src = videoUrl;
  video.load();

  try {
    await waitForEvent(video, 'loadedmetadata', 15000);
  } catch (err) {
    if (token !== state.playToken) return;
    console.error('[video] load failed', err);
    setLoading(false);
    setAudioBadge('error');
    toast(`Failed to load video for scene ${track.number}`);
    return;
  }
  if (token !== state.playToken) return;

  const dur = getDuration();
  const startT = Math.max(0, Math.min(time || 0, Math.max(0, dur - 0.25)));
  if (startT > 0.01) {
    video.currentTime = startT;
    await waitForEvent(video, 'seeked', 5000).catch(() => {});
  }
  if (token !== state.playToken) return;
  updateSeekDuration(dur);

  let shouldAutoplay = autoplay;
  if (flowScene != null) {
    if (state.game.pendingRestoreSelect) {
      const sel = state.game.pendingRestoreSelect;
      state.game.pendingRestoreSelect = null;
      showSelect(sel);
      if (sel.special) {
        state.game.markTriggered = true;
      } else {
        // End-of-clip branch: hold the last frame with the real overlay.
        shouldAutoplay = false;
        try { video.pause(); } catch (_) {}
      }
    }
    startGameTicker();
  }

  setLoading(false);
  updatePlayButton();
  updateSeekUI();

  // Start muted video immediately; it is always allowed to autoplay after a
  // user gesture and avoids the gesture expiring behind audio/wasm work.
  if (shouldAutoplay) {
    video.play().then(() => {
      updatePlayButton();
      if (state.engine && !state.engine.playing) state.engine.start(video.currentTime);
      saveProgress();
    }).catch((err) => {
      console.warn('[video] play blocked', err);
      updatePlayButton();
    });
  }

  const audioResult = await audioPromise;
  if (token !== state.playToken) {
    if (audioResult?.engine) { try { audioResult.engine.dispose(); } catch (_) {} }
    return;
  }
  if (audioResult?.engine) {
    state.engine = audioResult.engine;
    state.engine.setVolume(state.muted ? 0 : state.volume);
    setAudioBadge('ok', `ATRAC3+ wasm · ${state.engine.totalFrames} frames`);
    if (!video.paused && !video.ended) {
      state.engine.start(video.currentTime);
    }
  } else {
    state.engine = null;
    state.audioError = audioResult?.error || new Error('no audio context');
    setAudioBadge('fallback');
    toast('ATRAC3+ audio unavailable — playing video silently');
  }

  updatePlayButton();
  updateSeekUI();
  if (token === state.playToken) {
    startProgressTimer();
    saveProgress();
  }
}

function cleanupPlayer() {
  saveProgress();
  stopGameTicker();
  hideSelect();
  if (state.engine) {
    try { state.engine.dispose(); } catch (_) {}
    state.engine = null;
  }
  if (state.progressTimer) { clearInterval(state.progressTimer); state.progressTimer = 0; }
  clearTimeout(state.idleTimer);
  const v = state.video;
  if (v) {
    try { v.pause(); } catch (_) {}
    v.removeAttribute('src');
  }
  state.track = null;
  state.playToken++;
  if (v) v.load();
  const screen = $('player');
  screen.classList.remove('idle', 'panel-open', 'playing', 'selecting');
  screen.classList.add('paused');
  $('end-overlay').classList.remove('show');
  setLoading(false);
}

function leavePlayerToTitle() {
  cleanupPlayer();
  showScreen('title');
}

function leavePlayerToScenes() {
  cleanupPlayer();
  showScreen('scenes');
  renderScenes();
}

function hideEndOverlay() {
  $('end-overlay').classList.remove('show');
}

function onVideoEnded() {
  if (!state.track) return;
  if (state.engine) state.engine.stop();
  clearTimeout(state.idleTimer);
  const screen = $('player');
  screen.classList.remove('idle', 'playing');
  screen.classList.add('paused');
  updatePlayButton();
  if (state.game.active) {
    if (state.game.select && state.game.select.special) {
      // Special select pages loop their chapter-2 background if the end is
      // reached while the choice window is still open.
      const loop = specialLoopRegion();
      const v = state.video;
      if (loop && v) {
        try { v.currentTime = loop.start; } catch (_) {}
        v.play().catch(() => {});
        return;
      }
    }
    if (state.game.select && !state.game.select.special) {
      // Normal end-of-clip selection is already showing over the final frame.
      return;
    }
    resolveFlowEnd();
    return;
  }
  clearProgress();
  showFallbackEnd();
}

function togglePlay() {
  if (!state.track || !state.video) return;
  if (state.game.select) return;
  unlockAudio();
  if (state.video.paused || state.video.ended) {
    if (state.video.ended) return;
    state.video.play().catch(() => {});
  } else {
    state.video.pause();
  }
  scheduleIdle();
}

function seekTo(t) {
  if (!state.track || !state.video) return;
  const d = getDuration();
  const target = Math.max(0, Math.min(t, Math.max(0, d - 0.05)));
  state.video.currentTime = target;
  updateSeekUI();
}

function seekBy(dt) {
  if (!state.track || !state.video) return;
  seekTo((state.video.currentTime || 0) + dt);
}

function toggleFullscreen() {
  const screen = $('player');
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else if (screen.requestFullscreen) {
    screen.requestFullscreen().catch(() => {});
  }
}

function updateVolumeUI() {
  $('volume').value = String(state.volume);
  $('pl-mute').textContent = state.muted || state.volume === 0 ? '🔇' : '🔊';
  if (state.engine) state.engine.setVolume(state.muted ? 0 : state.volume);
}

function toggleMute() {
  state.muted = !state.muted;
  saveSettings();
  updateVolumeUI();
  toast(state.muted ? 'Muted' : `Volume ${Math.round(state.volume * 100)}%`, 1200);
}

function toggleBookmark() {
  if (!state.track || !state.video) return;
  const t = state.video.currentTime || 0;
  const existing = state.bookmarks.findIndex((b) => b.number === state.track.number && Math.abs(b.t - t) < 2.5);
  if (existing >= 0) {
    state.bookmarks.splice(existing, 1);
    toast('Bookmark removed', 1400);
  } else {
    state.bookmarks.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      number: state.track.number,
      clip: state.track.clip,
      t,
      createdAt: Date.now(),
    });
    toast(`★ Bookmarked scene ${state.track.number} at ${fmtTime(t)}`, 1700);
  }
  saveBookmarks();
  updateSeekUI();
  if ($('player').classList.contains('panel-open')) renderSide();
}

function togglePanel(force) {
  const screen = $('player');
  const open = typeof force === 'boolean' ? force : !screen.classList.contains('panel-open');
  screen.classList.toggle('panel-open', open);
  $('pl-panel-toggle').classList.toggle('active', open);
  if (open) {
    screen.classList.remove('idle');
    clearTimeout(state.idleTimer);
    renderSide();
  } else {
    scheduleIdle();
  }
}

function renderSide() {
  const body = $('side-body');
  const track = state.track;
  if (!track) { body.innerHTML = ''; return; }
  document.querySelectorAll('.side-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === state.panelTab);
  });
  if (state.panelTab === 'chapters') {
    const ch = track.chapters || [];
    const cur = chapterIndexAt(state.video?.currentTime || 0);
    let html = ch.map((c, i) => `
      <button type="button" class="chapter-item${i === cur ? ' current' : ''}" data-chapter="${i}">
        <span class="t">${esc(fmtTime(c.t))}</span>
        <span>${esc(c.label || 'Chapter ' + (i + 1))}</span>
      </button>`).join('');
    const bms = state.bookmarks.filter((b) => b.number === track.number).sort((a, b) => a.t - b.t);
    if (bms.length) {
      html += `<div class="info-grid" style="padding-top:14px;padding-bottom:2px"><dt style="grid-column:1/-1;color:#ffc2de;font-weight:800;letter-spacing:.08em;font-size:10px">BOOKMARKS IN THIS SCENE</dt></div>` +
        bms.map((b) => `
          <button type="button" class="chapter-item" data-bm-time="${b.t}" data-bm-id="${esc(b.id)}">
            <span class="t">★ ${esc(fmtTime(b.t))}</span>
            <span>Bookmark</span>
          </button>`).join('');
    }
    body.innerHTML = html || '<div class="empty-note">No chapters in this clip.</div>';
  } else if (state.panelTab === 'scenes') {
    const list = state.catalog.tracks.filter((t) => !t.placeholder);
    body.innerHTML = list.map((t) => `
      <button type="button" class="scene-item${t.number === track.number ? ' current' : ''}${t.available ? '' : ' unavailable'}" data-number="${esc(t.number)}" ${t.available ? '' : 'disabled'}>
        <span class="n">${esc(t.number)}</span>
        <span>${esc(t.name || (t.available ? 'Scene' : 'Not extracted'))}</span>
        <span class="d">${esc(fmtTime(t.duration))}</span>
      </button>`).join('');
  } else {
    const c = state.catalog;
    body.innerHTML = `
      <dl class="info-grid">
        <dt>Disc</dt><dd>${esc(c.disc.title)}</dd>
        <dt>Playlist magic</dt><dd>${esc(c.disc.playlistMagic)}</dd>
        <dt>Scene</dt><dd>${esc(track.number)} (track ${track.index + 1})</dd>
        <dt>Clip</dt><dd>${esc(track.clip)}</dd>
        <dt>Duration</dt><dd>${esc(fmtTime(track.duration))} (${track.duration.toFixed(3)} s)</dd>
        <dt>Chapters</dt><dd>${track.chapters.length}</dd>
        <dt>Playlist range</dt><dd>${track.start.toFixed(3)} – ${track.end.toFixed(3)} s</dd>
        <dt>Video</dt><dd>H.264 stream copy<br>${esc(track.video)}</dd>
        <dt>Audio</dt><dd>ATRAC3+ ${c.audio.sampleRate} Hz stereo<br>${state.engine ? state.engine.totalFrames + ' frames in wasm' : 'not loaded'}<br>${esc(track.audio)}</dd>
        <dt>Markers</dt><dd>${track.markers.map((m) => `${esc(m.name || '(start)')} @ ${m.seconds.toFixed(3)}s`).join('<br>') || '—'}</dd>
      </dl>`;
  }
}

function handleLoadKey(e) {
  const key = e.key;
  let handled = true;
  if (key === 'ArrowLeft') changeReelDigit((state.selectedReel + 5) % 6, 0);
  else if (key === 'ArrowRight') changeReelDigit((state.selectedReel + 1) % 6, 0);
  else if (key === 'ArrowUp') changeReelDigit(state.selectedReel, 1);
  else if (key === 'ArrowDown') changeReelDigit(state.selectedReel, -1);
  else if (key === 'Enter') onLoadOk();
  else if (key === 'Escape' || key === 'Backspace') onLoadBack();
  else handled = false;
  if (handled) e.preventDefault();
}

function handlePlayerKey(e) {
  const key = e.key;
  const tag = e.target?.tagName;
  if (tag === 'INPUT' && key !== 'Escape') return;
  let handled = true;
  if (state.game.select) {
    if (key === 'ArrowUp') moveSelectFocus('up');
    else if (key === 'ArrowDown') moveSelectFocus('down');
    else if (key === 'ArrowLeft') moveSelectFocus('left');
    else if (key === 'ArrowRight') moveSelectFocus('right');
    else if (key === 'Enter' || key === ' ' || key === 'z' || key === 'Z') confirmSelectChoice();
    else if (key === 'Escape') leavePlayerToTitle();
    else handled = false;
    if (handled) e.preventDefault();
    return;
  }
  if (key === ' ' || key === 'k' || key === 'K') togglePlay();
  else if (key === 'ArrowLeft') seekBy(-5);
  else if (key === 'ArrowRight') seekBy(5);
  else if (key === 'r' || key === 'R') rotateScreen();
  else if (key === 'f' || key === 'F') toggleFullscreen();
  else if (key === 'm' || key === 'M') toggleMute();
  else if (key === 'b' || key === 'B') toggleBookmark();
  else if (key === 'c' || key === 'C') togglePanel();
  else if (key === 'Escape') {
    if ($('player').classList.contains('panel-open')) togglePanel(false);
    else leavePlayerToTitle();
  } else handled = false;
  if (handled) e.preventDefault();
}

function setupPlayer() {
  const video = $('video');
  const screen = $('player');
  state.video = video;
  video.muted = true;
  video.playsInline = true;

  video.addEventListener('play', () => {
    updatePlayButton();
    if (state.engine && !state.engine.playing) state.engine.start(video.currentTime);
    scheduleIdle();
  });
  video.addEventListener('playing', () => {
    updatePlayButton();
    if (state.engine && !state.engine.playing) state.engine.start(video.currentTime);
    scheduleIdle();
  });
  video.addEventListener('pause', () => {
    if (state.track) saveProgress();
    clearTimeout(state.idleTimer);
    screen.classList.remove('idle');
    updatePlayButton();
    if (state.engine) state.engine.stop();
  });
  video.addEventListener('waiting', () => {
    if (state.engine) state.engine.stop();
  });
  video.addEventListener('seeking', () => {
    if (state.engine) state.engine.stop();
  });
  video.addEventListener('seeked', () => {
    state.seeking = false;
    if (state.track && state.engine && !video.paused && !video.ended) state.engine.start(video.currentTime);
    updateSeekUI();
  });
  video.addEventListener('timeupdate', () => {
    if (state.track) updateSeekUI();
  });
  video.addEventListener('loadedmetadata', () => {
    if (state.track && Number.isFinite(video.duration)) updateSeekDuration(video.duration);
  });
  video.addEventListener('ended', onVideoEnded);
  video.addEventListener('error', () => {
    if (state.track) {
      console.warn('[video] element error', video.error);
      setLoading(false);
      toast(`Video error for scene ${state.track.number}`);
    }
  });

  $('pl-back').addEventListener('click', leavePlayerToTitle);
  $('pl-play').addEventListener('click', togglePlay);
  $('pl-bigplay').addEventListener('click', togglePlay);
  $('pl-bookmark').addEventListener('click', toggleBookmark);
  $('pl-panel-toggle').addEventListener('click', () => togglePanel());
  $('rotationBtn').addEventListener('click', rotateScreen);
  $('pl-fullscreen').addEventListener('click', toggleFullscreen);
  $('pl-mute').addEventListener('click', toggleMute);
  $('player-center').addEventListener('click', togglePlay);
  $('select-choices').addEventListener('click', (e) => {
    const btn = e.target.closest('.sel-choice');
    if (!btn) return;
    e.preventDefault();
    confirmSelectChoice(Number(btn.dataset.index));
  });

  $('pl-prev').addEventListener('click', () => {
    if (!state.track) return;
    const prev = nextAvailableTrack(state.track, -1);
    if (prev) startFromClip(prev.number, { time: 0 });
    else toast('No previous scene', 1200);
  });
  $('pl-next').addEventListener('click', () => {
    if (!state.track) return;
    const next = nextAvailableTrack(state.track, +1);
    if (next) startFromClip(next.number, { time: 0 });
    else toast('No next scene', 1200);
  });

  video.addEventListener('click', togglePlay);
  video.addEventListener('dblclick', (e) => { e.preventDefault(); toggleFullscreen(); });

  $('seek').addEventListener('input', () => {
    if (!state.track) return;
    state.seeking = true;
    const d = getDuration();
    const t = Number($('seek').value) / 10000 * d;
    $('seek-played').style.width = (d > 0 ? t / d * 100 : 0).toFixed(3) + '%';
    $('pl-time').textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
  });
  $('seek').addEventListener('change', () => {
    if (!state.track) return;
    const d = getDuration();
    const t = Number($('seek').value) / 10000 * d;
    state.seeking = false;
    state.video.currentTime = t;
    updateSeekUI();
  });
  $('seek').addEventListener('pointerup', () => { state.seeking = false; });
  $('seek').addEventListener('pointercancel', () => { state.seeking = false; });

  $('volume').addEventListener('input', () => {
    state.volume = Math.max(0, Math.min(1, Number($('volume').value)));
    if (state.volume > 0 && state.muted) state.muted = false;
    saveSettings();
    updateVolumeUI();
  });

  screen.addEventListener('pointermove', scheduleIdle);
  screen.addEventListener('pointerdown', scheduleIdle);

  $('side-close').addEventListener('click', () => togglePanel(false));
  document.querySelectorAll('.side-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.panelTab = tab.dataset.tab;
      renderSide();
    });
  });
  $('side-body').addEventListener('click', (e) => {
    const ch = e.target.closest('[data-chapter]');
    if (ch && state.track) {
      const c = state.track.chapters[Number(ch.dataset.chapter)];
      if (c) seekTo(c.t);
      return;
    }
    const bm = e.target.closest('[data-bm-time]');
    if (bm) {
      seekTo(Number(bm.dataset.bmTime));
      return;
    }
    const sc = e.target.closest('.scene-item[data-number]');
    if (sc && !sc.disabled) startFromClip(sc.dataset.number, { time: 0 });
  });

  $('end-next').addEventListener('click', () => {
    if (!state.track) return;
    const next = nextAvailableTrack(state.track, +1);
    if (next) startFromClip(next.number, { time: 0 });
  });
  $('end-replay').addEventListener('click', () => {
    if (state.track) startFromClip(state.track.number, { time: 0 });
  });
  $('end-scenes').addEventListener('click', leavePlayerToScenes);
  $('end-title-btn').addEventListener('click', leavePlayerToTitle);
}

// ── Event wiring ────────────────────────────────────────────────────────────
function setupEvents() {
  // Title menu & links
  $('btn-start').addEventListener('click', onTitleStart);
  $('btn-load').addEventListener('click', onTitleLoad);
  $('btn-extra').addEventListener('click', openDiscModal);
  $('link-scenes').addEventListener('click', () => {
    showScreen('scenes');
    state.sceneFilter = 'all';
    document.querySelectorAll('#scene-filters .chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === 'all'));
    renderScenes();
  });
  $('link-disc').addEventListener('click', openDiscModal);
  $('link-weblink').addEventListener('click', openWeblinkModal);
  $('link-about').addEventListener('click', () => {
    renderAbout();
    openModal('about-modal');
  });

  // Scene browser
  $('scenes-back').addEventListener('click', () => showScreen('title'));
  $('scene-filters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.sceneFilter = chip.dataset.filter;
    document.querySelectorAll('#scene-filters .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderScenes();
  });
  $('scene-grid').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      state.bookmarks = state.bookmarks.filter((b) => b.id !== del.dataset.del);
      saveBookmarks();
      renderScenes();
      return;
    }
    const card = e.target.closest('.scene-card');
    if (!card || card.classList.contains('unavailable')) return;
    const t = card.dataset.time ? Number(card.dataset.time) : 0;
    startFromClip(card.dataset.number, { time: t });
  });

  // Load screen
  $('load-reels').addEventListener('click', (e) => {
    const slot = e.target.closest('.reel-slot');
    if (slot) changeReelDigit(Number(slot.dataset.index), 0);
  });
  $('load-reels').addEventListener('wheel', (e) => {
    const slot = e.target.closest('.reel-slot');
    if (!slot) return;
    e.preventDefault();
    changeReelDigit(Number(slot.dataset.index), e.deltaY < 0 ? 1 : -1);
  }, { passive: false });
  $('load-up').addEventListener('click', () => changeReelDigit(state.selectedReel, 1));
  $('load-down').addEventListener('click', () => changeReelDigit(state.selectedReel, -1));
  $('load-ok').addEventListener('click', onLoadOk);
  $('load-back').addEventListener('click', onLoadBack);
  $('load-bookmarks').addEventListener('click', (e) => {
    const chip = e.target.closest('.bm-chip');
    if (!chip) return;
    if (chip.dataset.resume) {
      const p = loadProgress();
      if (p && p.number) resumeSavedGame(p);
    } else if (chip.dataset.number) {
      startFromClip(chip.dataset.number, { time: Number(chip.dataset.time) || 0 });
    }
  });

  // Resume modal
  $('resume-yes').addEventListener('click', () => {
    const p = state.pendingResume;
    closeModal('resume-modal');
    if (p) resumeSavedGame(p);
  });
  $('resume-no').addEventListener('click', () => {
    closeModal('resume-modal');
    state.pendingResume = null;
    clearProgress();
    startFreshGame();
  });

  // Disc / password modal
  $('disc-digits').addEventListener('click', (e) => {
    const btn = e.target.closest('.disc-digit');
    if (!btn) return;
    const i = Number(btn.dataset.index);
    state.pw[i] = (state.pw[i] + 1) % 10;
    renderPw();
  });
  $('disc-digits').addEventListener('wheel', (e) => {
    const btn = e.target.closest('.disc-digit');
    if (!btn) return;
    e.preventDefault();
    const i = Number(btn.dataset.index);
    state.pw[i] = (state.pw[i] + (e.deltaY < 0 ? 1 : 9)) % 10;
    renderPw();
  }, { passive: false });
  $('disc-ok').addEventListener('click', () => {
    closeModal('disc-modal');
    toast(`Password ${state.pw.join('')} accepted — extra recollections unlock on Discs 2 & 3 in the original release.`, 3400);
  });
  $('disc-close').addEventListener('click', () => closeModal('disc-modal'));

  // Weblink modal
  $('web-yes').addEventListener('click', () => {
    const url = $('web-url').textContent;
    closeModal('weblink-modal');
    window.open(url, '_blank', 'noopener,noreferrer');
  });
  $('web-no').addEventListener('click', () => closeModal('weblink-modal'));

  // About
  $('about-close').addEventListener('click', () => closeModal('about-modal'));
  $('about-body').addEventListener('click', (e) => {
    if (e.target.closest('[data-source-change]')) openSetupFromApp();
  });

  // Modal backdrops
  document.querySelectorAll('.modal-backdrop').forEach((bd) => {
    bd.addEventListener('click', () => {
      const modal = bd.closest('.modal');
      if (modal) modal.classList.remove('open');
    });
  });

  // Global keyboard
  window.addEventListener('keydown', (e) => {
    if (anyModalOpen()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeTopModal();
      }
      return;
    }
    if (state.screen === 'load') { handleLoadKey(e); return; }
    if (state.screen === 'player') { handlePlayerKey(e); return; }
    if (state.screen === 'scenes') {
      if (e.key === 'Escape') { e.preventDefault(); showScreen('title'); }
      return;
    }
    if (state.screen === 'title') {
      if ((e.key === ' ' || e.key === 'Enter') && document.activeElement === document.body) {
        e.preventDefault();
        onTitleStart();
      }
    }
  });

  // Side / fullscreen / visibility changes
  document.addEventListener('fullscreenchange', () => {
    if (state.screen === 'player') scheduleIdle();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveProgress();
  });
  window.addEventListener('pagehide', saveProgress);
  window.addEventListener('beforeunload', saveProgress);

  // Some browsers block unmuted/muted title autoplay until first gesture.
  const retryTitleVideo = () => {
    if (state.screen === 'title' && !anyModalOpen()) startTitleVideo();
  };
  window.addEventListener('pointerdown', retryTitleVideo, { passive: true });

  // Unlock WebAudio on every user gesture as a fallback for resumed scenes.
  const gestureUnlock = () => { unlockAudio(); };
  document.addEventListener('pointerdown', gestureUnlock, { capture: true, passive: true });
  document.addEventListener('touchstart', gestureUnlock, { capture: true, passive: true });
  document.addEventListener('keydown', gestureUnlock, { capture: true });
}

// ── Boot / first-run disc loader ───────────────────────────────────────────
let setupBound = false;
let setupBusy = false;
let lastSetupInfo = {};

function registerSw() {
  if (!('serviceWorker' in navigator)) return;
  const doRegister = () => navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('[sw]', err));
  if (document.readyState === 'complete') doRegister();
  else window.addEventListener('load', doRegister, { once: true });
}

function setSetupStatus(msg, isError = false) {
  const el = $('setup-status');
  el.textContent = msg || '';
  el.classList.toggle('error', !!isError);
}

function setSetupProgress(info) {
  const wrap = $('setup-progress-wrap');
  if (!info) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const bar = $('setup-progress-bar');
  const label = $('setup-progress-label');
  if (info.phase === 'scan') {
    bar.style.width = '2%';
    label.textContent = info.current || 'Scanning folder…';
    return;
  }
  if (info.phase === 'done') {
    bar.style.width = '100%';
    label.textContent = `Copied ${formatBytes(info.total)} — ready`;
    return;
  }
  const pct = info.total > 0 ? Math.min(100, info.copied / info.total * 100) : 0;
  bar.style.width = pct.toFixed(1) + '%';
  label.textContent = `Copying ${info.filesDone}/${info.filesTotal} files · ${formatBytes(info.copied)} / ${formatBytes(info.total)} · ${info.current || ''}`;
}

function setSetupBusy(busy) {
  setupBusy = busy;
  for (const id of ['setup-copy', 'setup-handle', 'setup-remote-btn', 'setup-reconnect-btn', 'setup-bundled', 'setup-reset']) {
    const el = $(id);
    if (el) el.disabled = busy;
  }
}

function showSetup(info = {}) {
  lastSetupInfo = info || {};
  closeAllModals();
  state.screen = 'setup';
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $('setup').classList.add('active');
  document.body.dataset.screen = 'setup';
  setSetupBusy(false);
  setSetupProgress(null);
  setSetupStatus(info.error || '', !!info.error);

  const bundledBtn = $('setup-bundled');
  bundledBtn.hidden = !info.bundled;

  const rec = $('setup-reconnect');
  if (info.handle && info.needsPermission) {
    rec.hidden = false;
    $('setup-reconnect-name').textContent = info.handle.name ? `“${info.handle.name}” — browser needs permission again.` : 'Permission is required again.';
  } else {
    rec.hidden = true;
  }

  const hasPicker = typeof window.showDirectoryPicker === 'function';
  $('setup-handle').disabled = !hasPicker;
  $('setup-copy').disabled = !hasPicker;
  if (!hasPicker) {
    setSetupStatus('This browser does not support the File System Access API (showDirectoryPicker). Use a Chromium-based browser to load the extracted disc folder, or load it from an HTTP server below.', true);
  }
  const remoteInput = $('setup-remote-url');
  if (remoteInput) {
    remoteInput.value = info.remoteUrl || state.store?.getSavedRemote?.() || remoteInput.value || '';
  }
}

async function openSetupFromApp() {
  if (state.screen === 'player') cleanupPlayer();
  closeAllModals();
  let bundled = false;
  let handle = null;
  try {
    if (state.store) {
      bundled = await state.store.peekBundled();
      handle = await state.store.getSavedHandle();
    }
  } catch (_) {}
  showSetup({ bundled, handle, needsPermission: false, remoteUrl: state.store?.getSavedRemote?.() || '' });
}

function setupSetupUI() {
  if (setupBound) return;
  setupBound = true;

  $('setup-copy').addEventListener('click', async () => {
    if (setupBusy) return;
    if (typeof window.showDirectoryPicker !== 'function') {
      setSetupStatus('showDirectoryPicker is not available in this browser.', true);
      return;
    }
    let dir;
    try {
      dir = await window.showDirectoryPicker({ id: 'knj-disc', mode: 'read' });
    } catch (err) {
      if (err?.name !== 'AbortError') setSetupStatus(err?.message || String(err), true);
      return;
    }
    setSetupBusy(true);
    setSetupStatus('');
    try {
      await state.store.importToOpfs(dir, (info) => setSetupProgress(info));
      setSetupProgress({ phase: 'done', total: 0 });
      setSetupStatus('Copied into browser storage. Loading the title screen…');
      location.reload();
    } catch (err) {
      console.error(err);
      setSetupProgress(null);
      setSetupStatus(err?.message || String(err), true);
      setSetupBusy(false);
    }
  });

  $('setup-handle').addEventListener('click', async () => {
    if (setupBusy) return;
    if (typeof window.showDirectoryPicker !== 'function') {
      setSetupStatus('showDirectoryPicker is not available in this browser.', true);
      return;
    }
    let dir;
    try {
      dir = await window.showDirectoryPicker({ id: 'knj-disc', mode: 'read' });
    } catch (err) {
      if (err?.name !== 'AbortError') setSetupStatus(err?.message || String(err), true);
      return;
    }
    setSetupBusy(true);
    setSetupStatus('Checking folder…');
    try {
      await state.store.useHandleDirectory(dir);
      setSetupStatus('Folder connected. Loading the title screen…');
      location.reload();
    } catch (err) {
      console.error(err);
      setSetupStatus(err?.message || String(err), true);
      setSetupBusy(false);
    }
  });

  $('setup-remote-btn').addEventListener('click', async () => {
    if (setupBusy) return;
    const input = $('setup-remote-url');
    setSetupBusy(true);
    setSetupStatus('Contacting server…');
    try {
      await state.store.useRemote(input.value);
      setSetupStatus('Server connected. Loading the title screen…');
      location.reload();
    } catch (err) {
      console.error(err);
      setSetupStatus(err?.message || String(err), true);
      setSetupBusy(false);
    }
  });
  $('setup-remote-url').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('setup-remote-btn').click();
    }
  });

  $('setup-reconnect-btn').addEventListener('click', async () => {
    if (setupBusy) return;
    setSetupBusy(true);
    setSetupStatus('Requesting permission…');
    try {
      await state.store.reconnectHandle();
      location.reload();
    } catch (err) {
      setSetupStatus(err?.message || String(err), true);
      setSetupBusy(false);
    }
  });

  $('setup-bundled').addEventListener('click', () => {
    if (setupBusy) return;
    try {
      state.store.useBundled();
      location.reload();
    } catch (err) {
      setSetupStatus(err?.message || String(err), true);
    }
  });

  $('setup-reset').addEventListener('click', async () => {
    if (setupBusy) return;
    if (!confirm('Remove the saved folder handle and any OPFS copy of the disc data from this browser?')) return;
    setSetupBusy(true);
    try {
      await state.store.clearAll();
      localStorage.removeItem(STORE_PROGRESS);
    } catch (_) {}
    location.reload();
  });
}

async function activateDisc(catalog) {
  state.catalog = catalog;
  await state.store.preloadCatalog(catalog);
  renderTitle();
  setupLoadArt();
  setupDiscArt();
  setImg($('load-msg-a'), 'JA100002', 'TEX_LOAD_MSG1_A');
  setImg($('load-msg-b'), 'JA100002', 'TEX_LOAD_MSG1_B');
  $('volume').value = String(state.volume);
  setupPlayer();
  setupEvents();
  applyRotation();
  updateVolumeUI();
  updateLoadMsg();
  showScreen('title');
}

async function boot() {
  loadSettings();
  state.bookmarks = loadBookmarks();
  state.video = $('video');
  state.store = new DiscStore();
  setupSetupUI();
  registerSw();

  // Show the setup screen with a short loading state while restoring a source.
  let result;
  try {
    result = await state.store.boot();
  } catch (err) {
    console.error(err);
    result = { needsSetup: true, bundled: await state.store.peekBundled(), error: err?.message || String(err) };
  }
  if (!result || result.needsSetup) {
    showSetup(result || {});
    return;
  }
  try {
    await activateDisc(result.catalog);
  } catch (err) {
    console.error(err);
    showSetup({
      bundled: await state.store.peekBundled(),
      error: 'Failed to load disc data: ' + (err?.message || String(err)),
    });
  }
}

boot();
