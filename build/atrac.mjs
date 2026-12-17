// Node wrapper for the C++ ATRAC3+ decoder compiled to WebAssembly.
import fs from 'node:fs';

export const SAMPLES_PER_FRAME = 2048;
export const SAMPLE_RATE = 44100;

export function parseAt3p(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'AT3P') {
    throw new Error('bad .at3p magic');
  }
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt32LE(8);
  if (version !== 1) throw new Error('unsupported .at3p version ' + version);
  const frames = [];
  let off = 12;
  for (let i = 0; i < count; i++) {
    if (off + 2 > buf.length) throw new Error('truncated .at3p at frame ' + i);
    const len = buf.readUInt16LE(off);
    off += 2;
    if (off + len > buf.length) throw new Error('truncated .at3p payload at frame ' + i);
    frames.push(buf.subarray(off, off + len));
    off += len;
  }
  return { version, count, frames, end: off };
}

export function writeAt3p(frames) {
  let total = 12;
  for (const f of frames) total += 2 + f.length;
  const out = Buffer.allocUnsafe(total);
  out.write('AT3P', 0, 'latin1');
  out.writeUInt32LE(1, 4);
  out.writeUInt32LE(frames.length, 8);
  let off = 12;
  for (const f of frames) {
    out.writeUInt16LE(f.length, off);
    off += 2;
    f.copy(out, off);
    off += f.length;
  }
  return out;
}

export class AtracDecoder {
  constructor(instance) {
    this.ex = instance.exports;
    this.maxSamples = SAMPLES_PER_FRAME * 2;
    this.inPtr = this.ex.malloc(8192);
    this.outPtr = this.ex.malloc(this.maxSamples * 2);
    if (!this.ex.knj_atrac_init(2)) throw new Error('ATRAC3+ decoder init failed');
  }

  /** Decode one ATRAC3+ frame (sync header stripped). Returns Int16Array interleaved stereo. */
  decodeFrame(frame) {
    if (frame.length > 8192) throw new Error('ATRAC3+ frame too large');
    new Uint8Array(this.ex.memory.buffer, this.inPtr, frame.length).set(frame);
    const n = this.ex.knj_atrac_decode(this.inPtr, frame.length, this.outPtr, this.maxSamples);
    if (n <= 0) return new Int16Array(0);
    const view = new Int16Array(this.ex.memory.buffer, this.outPtr, n * 2);
    return view.slice();
  }
}

export async function loadAtracDecoder(wasmPath) {
  const module = await WebAssembly.compile(fs.readFileSync(wasmPath));
  let inst;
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
  return new AtracDecoder(inst);
}
