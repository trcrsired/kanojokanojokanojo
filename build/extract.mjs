#!/usr/bin/env node
// Build-time extractor for the Kanojo x Kanojo x Kanojo UMD Video disc.
//
// Reads UMD_VIDEO from the ISO (via 7z), extracts menu textures from the .RCO
// resources, parses PLAYLIST.UMD, demuxes each .MPS clip into:
//   docs/media/clips/NNNNN.mp4   (H.264 video, stream-copied with ffmpeg)
//   docs/media/audio/NNNNN.at3p  (raw ATRAC3+ frames for the wasm decoder)
// and writes docs/catalog.json for the PWA.
//
// Usage:
//   node build/extract.mjs [--iso <path>] [--out docs] [--clips all|1,3,6]
//                          [--no-media] [--force] [--jobs 4]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseRco, rcoImages } from './rco.mjs';
import { loadAtracDecoder, parseAt3p, writeAt3p, SAMPLES_PER_FRAME, SAMPLE_RATE } from './atrac.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = { out: path.join(ROOT, 'docs'), clips: 'all', media: true, force: false, jobs: 4, iso: process.env.KNJ_ISO || '', verifyAudio: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--iso') opts.iso = argv[++i];
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--clips') opts.clips = argv[++i];
    else if (a === '--no-media') opts.media = false;
    else if (a === '--force') opts.force = true;
    else if (a === '--jobs') opts.jobs = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (a === '--verify-audio') opts.verifyAudio = true;
    else if (a === '--help' || a === '-h') { console.log('see header of build/extract.mjs'); process.exit(0); }
    else throw new Error('unknown argument: ' + a);
  }
  return opts;
}

function findIso(explicit) {
  if (explicit) return path.resolve(explicit);
  const candidates = [];
  for (const dir of [ROOT, path.dirname(ROOT)]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (/\.iso$/i.test(f)) candidates.push(path.join(dir, f));
    }
  }
  if (!candidates.length) {
    throw new Error(
      'no .ISO found. Download the disc image yourself (it is not bundled):\n' +
      '  https://archive.org/download/kanojo-x-kanojo-x-kanojo-sanshimai-to-no-doki-doki-kyoudou-seikatsu-umd-pg\n' +
      'Then pass --iso <path> or place the .ISO next to the repo.'
    );
  }
  return candidates[0];
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: opts.stdio || 'inherit', encoding: 'utf8', ...opts });
  if (r.status !== 0) {
    if (opts.allowFail) return r;
    throw new Error(`${cmd} ${args.join(' ')} failed with status ${r.status}`);
  }
  return r;
}

function runQuiet(cmd, args) {
  return spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

// --- PARAM.SFO --------------------------------------------------------------
function parseSfo(buf) {
  const out = {};
  if (buf.length < 20 || buf.toString('latin1', 0, 4) !== '\0PSF') return out;
  const keyTable = buf.readUInt32LE(8);
  const dataTable = buf.readUInt32LE(12);
  const count = buf.readUInt32LE(16);
  for (let i = 0; i < count; i++) {
    const e = 20 + i * 16;
    if (e + 16 > buf.length) break;
    const keyOff = buf.readUInt16LE(e);
    const fmt = buf.readUInt16LE(e + 2);
    const len = buf.readUInt32LE(e + 4);
    const maxLen = buf.readUInt32LE(e + 8);
    const dataOff = buf.readUInt32LE(e + 12);
    let keyEnd = keyTable + keyOff;
    while (keyEnd < buf.length && buf[keyEnd] !== 0) keyEnd++;
    const key = buf.toString('utf8', keyTable + keyOff, keyEnd);
    const d = dataTable + dataOff;
    if (fmt === 0x0204) {
      const s = buf.toString('utf8', d, Math.min(buf.length, d + Math.max(0, len - 1)));
      out[key] = s;
    } else if (fmt === 0x0404 && d + 4 <= buf.length) {
      out[key] = buf.readUInt32LE(d);
    }
  }
  return out;
}

// --- PLAYLIST.UMD -----------------------------------------------------------
function parsePlaylist(buf) {
  const pl = { valid: false, error: '', magic: '', title: '', tracks: [] };
  if (buf.length < 0x130) { pl.error = 'too small'; return pl; }
  pl.magic = buf.toString('latin1', 0, 8);
  if (!/^UMD[VA]/.test(pl.magic)) { pl.error = 'bad magic'; return pl; }
  if (buf[0x30] > 0) pl.title = buf.toString('utf8', 0x31, 0x31 + buf[0x30]);
  let off = 0x136;
  const ntracks = buf.readUInt16BE(0x134);
  for (let t = 0; t < ntracks && off + 4 <= buf.length; t++) {
    const entLen = buf.readUInt32BE(off);
    if (entLen < 0x334 || off + 4 + entLen > buf.length) break;
    const entEnd = off + 4 + entLen;
    const cstr = (rel, max) => {
      let e = off + rel;
      const lim = Math.min(buf.length, off + rel + max, entEnd);
      while (e < lim && buf[e] !== 0) e++;
      return buf.toString('latin1', off + rel, e);
    };
    const name = cstr(0x37, 0x2db);
    const clip = cstr(0x31e, 8);
    const start = buf.readUInt32BE(off + 0x328) / 90000;
    const end = buf.readUInt32BE(off + 0x32e) / 90000;
    const nmark = buf.readUInt16BE(off + 0x336);
    const markers = [];
    let mo = off + 0x338;
    for (let m = 0; m < nmark && mo + 0x28 <= entEnd; m++) {
      const flag = buf[mo];
      const ts = buf.readUInt32BE(mo + 6) / 90000;
      let ne = mo + 0x10;
      const nlim = mo + 0x28;
      while (ne < nlim && buf[ne] !== 0) ne++;
      const mname = buf.toString('latin1', mo + 0x10, ne);
      markers.push({ flag, seconds: ts, name: mname });
      mo += 0x28;
    }
    pl.tracks.push({ index: t, name, clip, start, end, duration: end - start, markers });
    off = entEnd;
  }
  pl.valid = pl.tracks.length > 0;
  return pl;
}

// --- PSMF private-stream ATRAC3+ extraction --------------------------------
function extractAtracFrames(mps) {
  const chunks = [];
  let i = 0;
  const n = mps.length;
  const sc = Buffer.from([0, 0, 1]);
  while (i + 6 <= n) {
    const j = mps.indexOf(sc, i);
    if (j < 0 || j + 6 > n) break;
    const sid = mps[j + 3];
    if (sid === 0xb9) break;
    if (sid === 0xba) {
      i = j + ((mps[j + 4] & 0xc0) === 0x40 ? 14 : 12);
      continue;
    }
    const plen = mps.readUInt16BE(j + 4);
    if (plen === 0) break;
    const total = 6 + plen;
    if (j + total > n) break;
    if (sid === 0xbb) { i = j + total; continue; }
    if (sid === 0xbd) {
      if (j + 9 <= n) {
        const hdrLen = mps[j + 8];
        let p = j + 9 + hdrLen;
        const end = j + total;
        if (end - p >= 4 && mps[p] === 0) p += 4;
        else if (end > p) p = end;
        if (end > p) chunks.push(mps.subarray(p, end));
      }
    }
    i = j + total;
  }
  const audio = Buffer.concat(chunks);
  // Locate Sony ATRAC3+ frame sync: 0F D0 48 ?? 00 00 00 00.
  const syncs = [];
  for (let k = 0; k + 8 <= audio.length; k++) {
    if (audio[k] === 0x0f && audio[k + 1] === 0xd0 && audio[k + 2] === 0x48 &&
        audio[k + 4] === 0 && audio[k + 5] === 0 && audio[k + 6] === 0 && audio[k + 7] === 0) {
      syncs.push(k);
    }
  }
  if (syncs.length < 1) return { frames: [], syncs };
  const frames = [];
  for (let s = 0; s < syncs.length; s++) {
    const start = syncs[s];
    const next = s + 1 < syncs.length ? syncs[s + 1] : audio.length;
    const gap = next - start;
    if (gap < 16 || gap > 4096) break;
    frames.push(audio.subarray(start + 8, next));
  }
  return { frames, syncs };
}

function formatTime(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const iso = findIso(opts.iso);
  const outDir = opts.out;
  const cache = path.join(ROOT, 'build', '.cache');
  const discDir = path.join(cache, 'disc');
  const streamDir = path.join(cache, 'streams');
  const resDir = path.join(discDir, 'UMD_VIDEO', 'RESOURCE');

  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(path.join(outDir, 'assets', 'rco'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'assets', 'disc'), { recursive: true });

  console.log(`[extract] ISO: ${iso}`);
  console.log('[extract] extracting UMD_VIDEO metadata/resources with 7z ...');
  const metaPaths = [
    'UMD_VIDEO/PLAYLIST.UMD', 'UMD_VIDEO/PARAM.SFO',
    'UMD_VIDEO/ICON0.PNG', 'UMD_VIDEO/PIC0.PNG', 'UMD_VIDEO/PIC1.PNG',
  ];
  if (!fs.existsSync(path.join(discDir, 'UMD_VIDEO', 'PLAYLIST.UMD')) ||
      !fs.existsSync(path.join(resDir, 'JA100000.RCO'))) {
    run('7z', ['x', '-y', `-o${discDir}`, iso, ...metaPaths, 'UMD_VIDEO/RESOURCE/*', 'UMD_VIDEO/CLIPINF/*'].map(s => s), { stdio: 'ignore' });
  }
  // Ensure small metadata files exist even if cache was partial.
  for (const p of [...metaPaths, ...['JA100000.RCO', 'JA100001.RCO', 'JA100002.RCO'].map(f => `UMD_VIDEO/RESOURCE/${f}`)]) {
    if (!fs.existsSync(path.join(discDir, p))) {
      run('7z', ['x', '-y', `-o${discDir}`, iso, p], { stdio: 'ignore' });
    }
  }

  const playlistBuf = fs.readFileSync(path.join(discDir, 'UMD_VIDEO', 'PLAYLIST.UMD'));
  const playlist = parsePlaylist(playlistBuf);
  if (!playlist.valid) throw new Error('PLAYLIST.UMD parse failed: ' + playlist.error);
  console.log(`[extract] playlist: ${playlist.tracks.length} tracks, title="${playlist.title}"`);

  const sfoPath = path.join(discDir, 'UMD_VIDEO', 'PARAM.SFO');
  const sfo = fs.existsSync(sfoPath) ? parseSfo(fs.readFileSync(sfoPath)) : {};

  // --- RCO textures + metadata -------------------------------------------
  const catalogRco = {};
  for (const rcoName of ['JA100000', 'JA100001', 'JA100002']) {
    const rcoPath = path.join(resDir, rcoName + '.RCO');
    if (!fs.existsSync(rcoPath)) continue;
    const buf = fs.readFileSync(rcoPath);
    const parsed = parseRco(buf);
    if (!parsed.valid) { console.warn(`[rco] ${rcoName}: ${parsed.error}`); continue; }
    const dir = path.join(outDir, 'assets', 'rco', rcoName);
    fs.mkdirSync(dir, { recursive: true });
    const images = {};
    for (const im of rcoImages(parsed, buf)) {
      fs.writeFileSync(path.join(dir, im.file), im.data);
      images[im.name] = { file: `assets/rco/${rcoName}/${im.file}`, width: im.width, height: im.height };
    }
    const pages = parsed.pages.map(p => {
      const items = [];
      const walk = (off, depth) => {
        const o = parsed.objectsByOffset.get(off);
        if (!o) return;
        const img = parsed.imagesByOffset.get(o.imageOffset);
        items.push({
          name: o.name, type: o.type, depth,
          x: o.posX, y: o.posY, w: o.width, h: o.height,
          alpha: o.alpha,
          image: img ? img.name : null,
          event: o.onPushEvent || undefined,
        });
        for (const c of o.children) walk(c, depth + 1);
      };
      for (const c of p.children) walk(c, 0);
      return { name: p.name, items };
    });
    catalogRco[rcoName] = {
      objectCount: parsed.objects.length,
      imageCount: parsed.images.length,
      pageCount: parsed.pages.length,
      pages, images,
    };
    console.log(`[rco] ${rcoName}: ${parsed.images.length} images, ${parsed.objects.length} objects, ${parsed.pages.length} pages`);
  }

  for (const [src, dst] of [['ICON0.PNG', 'icon0.png'], ['PIC0.PNG', 'pic0.png'], ['PIC1.PNG', 'pic1.png']]) {
    const s = path.join(discDir, 'UMD_VIDEO', src);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(outDir, 'assets', 'disc', dst));
  }

  // --- Copy/locate core wasm ---------------------------------------------
  const wasmBuild = path.join(ROOT, 'build', 'knj_atrac.wasm');
  const wasmOutDir = path.join(outDir, 'wasm');
  fs.mkdirSync(wasmOutDir, { recursive: true });
  if (!fs.existsSync(wasmBuild)) {
    console.log('[extract] building core wasm ...');
    run('bash', [path.join(__dirname, 'build-core.sh'), wasmBuild]);
  }
  fs.copyFileSync(wasmBuild, path.join(wasmOutDir, 'knj_atrac.wasm'));

  // --- Decide which clips to process -------------------------------------
  const allNumbers = playlist.tracks.map(t => t.clip).filter(c => /^\d+$/.test(c)).map(c => parseInt(c, 10));
  let selected;
  if (!opts.media) selected = [];
  else if (opts.clips === 'all') selected = allNumbers;
  else {
    selected = [];
    for (const part of String(opts.clips).split(',')) {
      const m = part.match(/^(\d+)(?:-(\d+))?$/);
      if (!m) continue;
      const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
      for (let k = Math.min(a, b); k <= Math.max(a, b); k++) selected.push(k);
    }
    selected = [...new Set(selected)];
  }

  const clipDir = path.join(outDir, 'media', 'clips');
  const audioDir = path.join(outDir, 'media', 'audio');
  if (selected.length) {
    fs.mkdirSync(clipDir, { recursive: true });
    fs.mkdirSync(audioDir, { recursive: true });
    // Extract streams not yet cached.
    const missingStreams = selected.filter(n => !fs.existsSync(path.join(streamDir, 'UMD_VIDEO', 'STREAM', `${String(n).padStart(5, '0')}.MPS`)));
    if (missingStreams.length) {
      console.log(`[extract] extracting ${missingStreams.length} stream(s) with 7z ...`);
      const streamPaths = missingStreams.map(n => `UMD_VIDEO/STREAM/${String(n).padStart(5, '0')}.MPS`);
      // 7z has a command-line length limit; extract in chunks.
      for (let k = 0; k < streamPaths.length; k += 40) {
        run('7z', ['x', '-y', `-o${streamDir}`, iso, ...streamPaths.slice(k, k + 40)], { stdio: 'ignore' });
      }
    }
    let wasmPath = wasmBuild;
    let decoder = null;
    if (opts.verifyAudio) decoder = await loadAtracDecoder(wasmPath);

    const todo = selected.slice();
    const total = todo.length;
    let done = 0;
    const worker = async () => {
      while (todo.length) {
        const n = todo.shift();
        const num = String(n).padStart(5, '0');
        const mpsPath = path.join(streamDir, 'UMD_VIDEO', 'STREAM', num + '.MPS');
        const mp4Path = path.join(clipDir, num + '.mp4');
        const at3Path = path.join(audioDir, num + '.at3p');
        const needMp4 = opts.force || !fs.existsSync(mp4Path) || fs.statSync(mp4Path).size === 0;
        const needAt3 = opts.force || !fs.existsSync(at3Path) || fs.statSync(at3Path).size <= 12;
        if (!needMp4 && !needAt3) { done++; continue; }
        if (!fs.existsSync(mpsPath)) { console.warn(`[media] missing stream ${num}`); done++; continue; }
        const r = runQuiet('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', mpsPath, '-c:v', 'copy', '-an', '-movflags', '+faststart', mp4Path]);
        if (r.status !== 0) console.warn(`[media] ffmpeg failed for ${num}: ${r.stderr.trim().slice(0, 200)}`);
        if (needAt3 || needMp4) {
          const mps = fs.readFileSync(mpsPath);
          const { frames } = extractAtracFrames(mps);
          if (frames.length) {
            fs.writeFileSync(at3Path, writeAt3p(frames));
            if (decoder) {
              // Decode every 200th frame as a sanity check.
              for (let f = 0; f < frames.length; f += 200) decoder.decodeFrame(frames[f]);
            }
          } else {
            console.warn(`[media] no ATRAC3+ frames in ${num}`);
          }
          if (opts.verifyAudio && frames.length) {
            const pcm = decoder.decodeFrame(frames[0]);
            if (!pcm.length) console.warn(`[media] decoder rejected first frame of ${num}`);
          }
        }
        done++;
        console.log(`[media] ${done}/${total} clip ${num}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(opts.jobs, Math.max(1, total)) }, worker));
  }

  // --- Catalog ------------------------------------------------------------
  const tracks = playlist.tracks.map((t) => {
    const num = /^\d+$/.test(t.clip) ? String(parseInt(t.clip, 10)).padStart(5, '0') : t.clip;
    const videoFile = `media/clips/${num}.mp4`;
    const audioFile = `media/audio/${num}.at3p`;
    const available = fs.existsSync(path.join(outDir, videoFile)) && fs.existsSync(path.join(outDir, audioFile));
    const chapters = [];
    for (const m of t.markers) {
      const rel = Math.max(0, m.seconds - t.start);
      if (rel >= t.duration - 0.15) continue;
      let label = m.name || '';
      if (!label) label = chapters.length ? `Marker ${chapters.length + 1}` : 'Start';
      if (chapters.length && Math.abs(chapters[chapters.length - 1].t - rel) < 0.01) continue;
      chapters.push({ t: rel, label });
    }
    if (!chapters.length || chapters[0].t > 0.05) chapters.unshift({ t: 0, label: 'Start' });
    const isPlaceholder = t.duration < 2.5 && !t.name;
    return {
      index: t.index,
      clip: t.clip,
      number: num,
      name: t.name || '',
      start: t.start,
      end: t.end,
      duration: t.duration,
      markers: t.markers.map(m => ({ flag: m.flag, seconds: m.seconds, name: m.name })),
      chapters,
      video: available ? videoFile : null,
      audio: available ? audioFile : null,
      available,
      placeholder: isPlaceholder,
    };
  });

  const catalog = {
    generatedAt: new Date().toISOString(),
    mediaBuilt: selected.length === allNumbers.length,
    disc: {
      title: sfo.TITLE || 'Kanojo x Kanojo x Kanojo Sanshimai to no DokiDoki Kyoudou Seikatsu DISC1',
      discId: sfo.DISC_ID || '',
      category: sfo.CATEGORY || 'UMD_VIDEO',
      publisher: sfo.PUBLISHER || '',
      images: {
        icon0: 'assets/disc/icon0.png',
        pic0: 'assets/disc/pic0.png',
        pic1: 'assets/disc/pic1.png',
      },
      playlistTitle: playlist.title,
      playlistMagic: playlist.magic,
    },
    wasm: 'wasm/knj_atrac.wasm',
    startClip: 3,       // PLAY_START_PLAYLIST = 3 in JA100000.RCO's VSMX script
    startChapter: 1,
    audio: { sampleRate: SAMPLE_RATE, samplesPerFrame: SAMPLES_PER_FRAME, channels: 2 },
    rco: catalogRco,
    tracks,
  };
  fs.writeFileSync(path.join(outDir, 'catalog.json'), JSON.stringify(catalog, null, 1));
  const availCount = tracks.filter(t => t.available).length;
  console.log(`[extract] wrote ${path.join(outDir, 'catalog.json')} (${tracks.length} tracks, ${availCount} clips ready)`);
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });
