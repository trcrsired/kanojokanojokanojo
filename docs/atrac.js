// Browser ATRAC3+ audio engine: decodes raw .at3p frames with the C++ core
// compiled to WebAssembly and schedules them through WebAudio in sync with a
// silent <video> element.

const SYNC = 0x0f;

function parseAt3p(buffer) {
  const u8 = new Uint8Array(buffer);
  if (u8.length < 12 || u8[0] !== 0x41 || u8[1] !== 0x54 || u8[2] !== 0x33 || u8[3] !== 0x50) {
    throw new Error('bad .at3p magic');
  }
  const dv = new DataView(buffer);
  const version = dv.getUint32(4, true);
  const count = dv.getUint32(8, true);
  if (version !== 1) throw new Error('unsupported .at3p version ' + version);
  const offsets = new Uint32Array(count);
  const lengths = new Uint16Array(count);
  let off = 12;
  for (let i = 0; i < count; i++) {
    if (off + 2 > u8.length) throw new Error('truncated .at3p');
    const len = dv.getUint16(off, true);
    off += 2;
    if (off + len > u8.length) throw new Error('truncated .at3p payload');
    offsets[i] = off;
    lengths[i] = len;
    off += len;
  }
  return { u8, offsets, lengths, count };
}

export async function loadAtracWasm(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('failed to load wasm: ' + res.status);
  const bytes = await res.arrayBuffer();
  const module = await WebAssembly.compile(bytes);
  let inst;
  let mem = null;
  const imports = {
    wasi_snapshot_preview1: {
      clock_time_get(id, precision, timePtr) {
        const dv = new DataView(inst.exports.memory.buffer);
        dv.setBigUint64(timePtr, BigInt(Math.round(Date.now() * 1e6)), true);
        return 0;
      },
      fd_close: () => 0,
      fd_seek: () => 0,
      fd_write: (fd, iovs, n, nwritten) => {
        new DataView(inst.exports.memory.buffer).setUint32(nwritten, 0, true);
        return 0;
      },
    },
  };
  inst = await WebAssembly.instantiate(module, imports);
  return inst;
}

export class AtracAudioEngine {
  constructor(wasm, at3p, opts = {}) {
    this.ex = wasm.exports;
    this.sampleRate = opts.sampleRate || 44100;
    this.samplesPerFrame = opts.samplesPerFrame || 2048;
    this.frameDuration = this.samplesPerFrame / this.sampleRate;
    this.data = at3p;
    this.totalFrames = at3p.count;

    this.maxSamples = this.samplesPerFrame * 2;
    this.inPtr = this.ex.malloc(8192);
    this.outPtr = this.ex.malloc(this.maxSamples * 2);
    if (!this.ex.knj_atrac_init(2)) throw new Error('ATRAC3+ decoder init failed');

    this.sharedCtx = opts.audioContext || null;
    this.ctx = null;
    this.gain = null;
    this.volume = 0.8;
    this.playing = false;
    this.scheduled = [];
    this.timer = 0;
    this.nextFrame = 0;
    this.nextCtx = 0;
    this.anchorVideo = 0;
    this.anchorCtx = 0;
    this.decodePos = 0;
    this.primed = false;
  }

  static async fromWasm(wasm, audioUrl, opts = {}) {
    const audioRes = await fetch(audioUrl);
    if (!audioRes.ok) throw new Error('failed to load audio: ' + audioRes.status);
    const at3p = parseAt3p(await audioRes.arrayBuffer());
    return new AtracAudioEngine(wasm, at3p, opts);
  }

  static async create(wasmUrl, audioUrl, opts = {}) {
    const wasm = await loadAtracWasm(wasmUrl);
    return AtracAudioEngine.fromWasm(wasm, audioUrl, opts);
  }

  ensureContext() {
    if (!this.ctx) {
      if (this.sharedCtx) {
        this.ctx = this.sharedCtx;
      } else {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC();
      }
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  _decodeRaw(frameIndex) {
    const len = this.data.lengths[frameIndex];
    const off = this.data.offsets[frameIndex];
    const inView = new Uint8Array(this.ex.memory.buffer, this.inPtr, len);
    inView.set(this.data.u8.subarray(off, off + len));
    return this.ex.knj_atrac_decode(this.inPtr, len, this.outPtr, this.maxSamples);
  }

  _prime(startFrame) {
    this.ex.knj_atrac_reset();
    const warm = 4;
    const from = Math.max(0, startFrame - warm);
    for (let f = from; f < startFrame; f++) this._decodeRaw(f);
    this.decodePos = startFrame;
    this.primed = true;
  }

  _decodeChunk(count) {
    const spf = this.samplesPerFrame;
    if (!this.primed) this._prime(this.decodePos);
    let framesDone = 0;
    const left = new Float32Array(count * spf);
    const right = new Float32Array(count * spf);
    for (let i = 0; i < count; i++) {
      const f = this.decodePos + i;
      if (f >= this.totalFrames) break;
      const n = this._decodeRaw(f);
      if (n > 0) {
        const samples = Math.min(n, spf);
        const pcm = new Int16Array(this.ex.memory.buffer, this.outPtr, samples * 2);
        const base = i * spf;
        for (let j = 0; j < samples; j++) {
          left[base + j] = pcm[j * 2] / 32768;
          right[base + j] = pcm[j * 2 + 1] / 32768;
        }
      }
      framesDone++;
    }
    this.decodePos += framesDone;
    return { left, right, framesDone };
  }

  _clearScheduled() {
    for (const s of this.scheduled) {
      try { s.onended = null; s.stop(); } catch (_) {}
      try { s.disconnect(); } catch (_) {}
    }
    this.scheduled.length = 0;
  }

  start(videoTime) {
    const ctx = this.ensureContext();
    if (this.timer) { clearInterval(this.timer); this.timer = 0; }
    this._clearScheduled();
    this.playing = true;
    let frame = Math.ceil(videoTime / this.frameDuration - 1e-4);
    if (!Number.isFinite(frame) || frame < 0) frame = 0;
    if (frame >= this.totalFrames) { this.playing = false; return; }
    const frameTime = frame * this.frameDuration;
    const lead = 0.03 + (frameTime - videoTime);
    this.nextFrame = frame;
    this.nextCtx = ctx.currentTime + Math.max(0.02, lead);
    this.anchorVideo = frameTime;
    this.anchorCtx = this.nextCtx;
    this._prime(frame);
    this._pump();
    this.timer = setInterval(() => this._pump(), 80);
  }

  stop() {
    this.playing = false;
    if (this.timer) { clearInterval(this.timer); this.timer = 0; }
    this._clearScheduled();
    this.primed = false;
  }

  _pump() {
    if (!this.playing || !this.ctx) return;
    if (this.nextFrame >= this.totalFrames) return;
    const ctx = this.ctx;
    // Keep roughly one second queued ahead.
    while (this.nextCtx - ctx.currentTime < 1.0 && this.nextFrame < this.totalFrames) {
      const chunkFrames = Math.min(20, this.totalFrames - this.nextFrame);
      const { left, right, framesDone } = this._decodeChunk(chunkFrames);
      if (!framesDone) break;
      const frames = framesDone;
      const len = frames * this.samplesPerFrame;
      const buf = ctx.createBuffer(2, len, this.sampleRate);
      buf.copyToChannel(left.subarray(0, len), 0);
      buf.copyToChannel(right.subarray(0, len), 1);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.gain);
      let when = this.nextCtx;
      const minWhen = ctx.currentTime + 0.01;
      if (when < minWhen) {
        // We fell behind (tab throttling / slow decode): resync timeline.
        when = minWhen;
        this.anchorCtx += (when - this.nextCtx);
      }
      src._endTime = when + buf.duration;
      src.start(when);
      this.scheduled.push(src);
      this.nextCtx = when + buf.duration;
      this.nextFrame += frames;
    }
    // Prune finished sources.
    const now = ctx.currentTime;
    if (this.scheduled.length > 8) {
      const keep = [];
      for (const s of this.scheduled) {
        if (s._endTime && s._endTime <= now - 0.1) {
          try { s.disconnect(); } catch (_) {}
        } else {
          keep.push(s);
        }
      }
      this.scheduled = keep;
    }
  }

  dispose() {
    this.stop();
    try { this.ex.free(this.inPtr); this.ex.free(this.outPtr); } catch (_) {}
    if (this.gain) { try { this.gain.disconnect(); } catch (_) {} this.gain = null; }
    if (this.ctx && this.ctx !== this.sharedCtx) {
      try { this.ctx.close(); } catch (_) {}
    }
    this.ctx = null;
  }
}
