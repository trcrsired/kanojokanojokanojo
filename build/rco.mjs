// JavaScript port of the fixed UMDPlay RCO parser (core/src/rco_parser.cpp).
// Used at build time to extract PNG textures, object trees and page metadata.

const NULL = 0xFFFFFFFF;
const HEADER_SIZE = 0xA4;
const ENTRY_SIZE = 40;
const MAX_ENTRIES = 20000;
const MAX_DEPTH = 32;

export const RCO_ID = { MAIN: 1, VSMX: 2, TEXT: 3, IMG: 4, MODEL: 5, SOUND: 6, FONT: 7, OBJ: 8, ANIM: 9 };
export const ObjType = {
  PAGE: 1, PLANE: 2, BUTTON: 3, XMENU: 4, XMLIST: 5, XLIST: 6, PROGRESS: 7,
  SCROLL: 8, MLIST: 9, MITEM: 10, XITEM: 12, TEXT: 13, MODEL: 14, SPIN: 15,
  ACTION: 16, ITEMSPIN: 17, GROUP: 18, LLIST: 19, LITEM: 20, EDIT: 21,
  CLOCK: 22, ILIST: 23, IITEM: 24, ICON: 25, UBUTTON: 26,
};

function objDataSize(type) {
  switch (type) {
    case 1: return 36;
    case 2: return 76;
    case 3: return 164;
    case 4: return 108;
    case 5: return 24;
    case 6: return 124;
    case 7: return 100;
    case 8: return 120;
    case 9: return 176;
    case 10: return 24;
    case 12: return 24;
    case 13: return 224;
    case 14: return 72;
    case 15: return 156;
    case 16: return 8;
    case 17: return 168;
    case 18: return 64;
    case 19: return 144;
    case 20: return 24;
    case 21: return 184;
    case 22: return 176;
    case 23: return 100;
    case 24: return 16;
    case 25: return 88;
    case 26: return 132;
    default: return 0;
  }
}

function cstr(buf, start, maxEnd) {
  if (start < 0 || start >= maxEnd) return '';
  let e = start;
  while (e < maxEnd && buf[e] !== 0) e++;
  return buf.toString('latin1', start, e);
}

export function parseRco(buf) {
  const d = buf;
  const n = d.length;
  const r = {
    valid: false, error: '', size: n,
    pMain: NULL, pVsmx: NULL, pText: NULL, pSound: NULL, pModel: NULL,
    pImg: NULL, pFont: NULL, pObj: NULL, pAnim: NULL,
    pLabel: NULL, lLabel: 0, pEvent: NULL, lEvent: 0, pImgData: NULL, lImgData: 0,
    images: [], imagesByOffset: new Map(), objects: [], objectsByOffset: new Map(),
    pages: [], events: [], texts: [],
  };
  if (n < HEADER_SIZE) { r.error = 'too small'; return r; }
  if (d[0] !== 0 || d[1] !== 0x50 || d[2] !== 0x52 || d[3] !== 0x46) {
    r.error = 'bad magic'; return r;
  }
  const u32 = (o) => (o + 4 <= n ? d.readUInt32LE(o) : NULL);
  const u16 = (o) => (o + 2 <= n ? d.readUInt16LE(o) : 0);
  const f32 = (o) => (o + 4 <= n ? d.readFloatLE(o) : 0);

  r.pMain = u32(0x10); r.pVsmx = u32(0x14); r.pText = u32(0x18);
  r.pSound = u32(0x1C); r.pModel = u32(0x20); r.pImg = u32(0x24);
  r.pFont = u32(0x2C); r.pObj = u32(0x30); r.pAnim = u32(0x34);
  r.pLabel = u32(0x40); r.lLabel = u32(0x44);
  r.pEvent = u32(0x48); r.lEvent = u32(0x4C);
  r.pImgData = u32(0x80); r.lImgData = u32(0x84);
  const pTextData = u32(0x38);

  if (r.pEvent !== NULL && r.lEvent > 0 && r.pEvent < n) {
    const end = Math.min(n, r.pEvent + r.lEvent);
    let i = r.pEvent;
    while (i < end) {
      let e = i;
      while (e < end && d[e] !== 0) e++;
      r.events.push({ offset: i - r.pEvent, name: d.toString('latin1', i, e) });
      i = e < end ? e + 1 : end;
    }
  }
  const eventName = (value) => {
    if (value === NULL || r.pEvent === NULL) return '';
    const off = r.pEvent + value;
    if (off >= n) return '';
    return cstr(d, off, Math.min(n, r.pEvent + r.lEvent));
  };
  const labelAt = (off) => {
    if (off === NULL || r.pLabel === NULL) return '';
    const o = r.pLabel + off;
    if (o >= n) return '';
    return cstr(d, o, r.lLabel ? Math.min(n, r.pLabel + r.lLabel) : n);
  };

  const entries = [];
  const seen = new Map();
  const parseEntry = (off, depth, parentOff) => {
    if (entries.length >= MAX_ENTRIES) return off + ENTRY_SIZE;
    if (off + ENTRY_SIZE > n) return off + ENTRY_SIZE;
    if (seen.has(off)) {
      // The p_main tree overlaps the p_obj tree; skip already visited entries.
      const e0 = entries[seen.get(off)];
      return e0.end > off ? e0.end : off + ENTRY_SIZE;
    }
    const e = {
      offset: off, type: d[off], id: d[off + 1],
      labelOffset: u32(off + 4), entrySize: u32(off + 12), numSub: u32(off + 16),
      parentOff, depth, label: '', payload: off + ENTRY_SIZE, end: off + ENTRY_SIZE,
      vsmxOff: 0, vsmxLen: 0, imgFormat: 0, imgComp: 0, imgPacked: 0, imgOff: 0,
      textLang: 0, textFmt: 0, textNum: 0, textIdxOff: 0,
    };
    e.label = labelAt(e.labelOffset);
    let pos = e.payload;
    switch (e.id) {
      case RCO_ID.VSMX:
        if (e.type === 1) {
          e.vsmxOff = u32(pos); e.vsmxLen = u32(pos + 4);
          pos = e.payload + 8 + e.vsmxOff + e.vsmxLen;
          pos = (pos + 3) & ~3;
        }
        break;
      case RCO_ID.IMG:
      case RCO_ID.MODEL:
        if (e.type === 1) {
          e.imgFormat = u16(pos); e.imgComp = u16(pos + 2);
          e.imgPacked = u32(pos + 4); e.imgOff = u32(pos + 8);
          pos = e.payload + 12 + (e.imgComp !== 0 ? 4 : 0);
        }
        break;
      case RCO_ID.TEXT:
        if (e.type === 1) {
          e.textLang = u16(pos); e.textFmt = u16(pos + 2); e.textNum = u32(pos + 4);
          e.textIdxOff = pos + 8;
          pos = e.payload + 8 + 12 * e.textNum;
        }
        break;
      case RCO_ID.SOUND:
        if (e.type === 1) pos = e.payload + 16;
        break;
      case RCO_ID.OBJ:
      case RCO_ID.ANIM:
        if (e.type > 0) {
          let es = e.entrySize;
          if (es === 0) es = ENTRY_SIZE + objDataSize(e.type);
          pos = off + es;
        }
        break;
      default: break;
    }
    const idx = entries.length;
    seen.set(off, idx);
    entries.push(e);
    if (depth < MAX_DEPTH && e.numSub > 0) {
      let child = pos;
      for (let i = 0; i < e.numSub; i++) {
        if (child + ENTRY_SIZE > n) break;
        const childEnd = parseEntry(child, depth + 1, off);
        if (childEnd <= child) break;
        child = childEnd;
      }
      e.end = child;
      return child;
    }
    e.end = pos;
    return pos;
  };

  // p_obj holds the authoritative page/object tree. Walk it first, then
  // p_main for any non-object resources not reachable from p_obj.
  if (r.pObj !== NULL && r.pObj + ENTRY_SIZE <= n) parseEntry(r.pObj, 0, NULL);
  if (r.pMain !== NULL && r.pMain + ENTRY_SIZE <= n) parseEntry(r.pMain, 0, NULL);

  for (const e of entries) {
    if (e.id === RCO_ID.IMG && e.type === 1) {
      const im = {
        format: e.imgFormat, entryOffset: e.offset, name: e.label,
        offset: 0, size: e.imgPacked, width: 0, height: 0,
      };
      if (r.pImgData !== NULL) {
        im.offset = r.pImgData + e.imgOff;
        if (im.offset + 24 <= n && d.compare(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 0, 4, im.offset, im.offset + 4) === 0) {
          im.width = d.readUInt32BE(im.offset + 16);
          im.height = d.readUInt32BE(im.offset + 20);
          let j = im.offset + 8;
          while (j + 8 <= n) {
            if (d[j] === 0x49 && d[j + 1] === 0x45 && d[j + 2] === 0x4e && d[j + 3] === 0x44) { j += 8; break; }
            j++;
          }
          im.size = j - im.offset;
        } else {
          im.offset = e.imgOff;
        }
      }
      r.images.push(im);
      r.imagesByOffset.set(im.entryOffset, im);
    } else if (e.id === RCO_ID.TEXT && e.type === 1) {
      for (let i = 0; i < e.textNum; i++) {
        const labOff = u32(e.textIdxOff + 12 * i);
        const length = u32(e.textIdxOff + 12 * i + 4);
        const offset = u32(e.textIdxOff + 12 * i + 8);
        let value = '';
        if (pTextData !== NULL && pTextData + offset < n) {
          let o = pTextData + offset;
          while (o + 1 < n && !(d[o] === 0 && d[o + 1] === 0)) {
            value += String.fromCharCode(d[o]);
            o += 2;
          }
        }
        r.texts.push({ label: labelAt(labOff), value, length, offset });
      }
    } else if (e.id === RCO_ID.OBJ && e.type > 0) {
      const o = {
        offset: e.offset, type: e.type, name: e.label, parent: e.parentOff,
        depth: e.depth,
        posX: 0, posY: 0, posZ: 0, red: 1, green: 1, blue: 1, alpha: 1,
        width: 0, height: 0, depthZ: 0, scaleW: 1, scaleH: 1, scaleD: 1,
        image: { kind: 0xFFFF, aux: 0, value: NULL },
        text: { kind: 0xFFFF, aux: 0, value: NULL },
        onInit: { kind: 0xFFFF, aux: 0, value: NULL },
        onPush: { kind: 0xFFFF, aux: 0, value: NULL },
        onFocusIn: { kind: 0xFFFF, aux: 0, value: NULL },
        onFocusOut: { kind: 0xFFFF, aux: 0, value: NULL },
        imageOffset: NULL, onPushEvent: '', onInitEvent: '',
        onFocusInEvent: '', onFocusOutEvent: '', children: [],
      };
      const p = e.payload;
      const readRef = (at) => ({
        kind: u16(at), aux: u16(at + 2), value: u32(at + 4),
      });
      if (e.type !== ObjType.PAGE && e.type !== ObjType.ACTION && objDataSize(e.type) >= 64) {
        o.posX = f32(p); o.posY = f32(p + 4); o.posZ = f32(p + 8);
        o.red = f32(p + 12); o.green = f32(p + 16); o.blue = f32(p + 20);
        o.alpha = f32(p + 24);
        o.width = f32(p + 28); o.height = f32(p + 32); o.depthZ = f32(p + 36);
        o.scaleW = f32(p + 40); o.scaleH = f32(p + 44); o.scaleD = f32(p + 48);
        o.onInit = readRef(p + 56);
        if (e.type === ObjType.BUTTON) {
          o.image = readRef(p + 64);
          o.text = readRef(p + 88);
          o.onPush = readRef(p + 96);
          o.onFocusIn = readRef(p + 104);
          o.onFocusOut = readRef(p + 112);
        } else if (e.type === ObjType.UBUTTON) {
          o.image = readRef(p + 64);
          o.onPush = readRef(p + 72);
          o.onFocusIn = readRef(p + 80);
          o.onFocusOut = readRef(p + 88);
        } else if (e.type === ObjType.PLANE) {
          o.image = readRef(p + 64);
        }
      } else if (e.type === ObjType.PAGE) {
        o.onInit = readRef(p + 4);
      }
      if (o.image.kind === 0x402) o.imageOffset = o.image.value;
      if (o.onPush.kind === 0x400) o.onPushEvent = eventName(o.onPush.value);
      if (o.onInit.kind === 0x400) o.onInitEvent = eventName(o.onInit.value);
      if (o.onFocusIn.kind === 0x400) o.onFocusInEvent = eventName(o.onFocusIn.value);
      if (o.onFocusOut.kind === 0x400) o.onFocusOutEvent = eventName(o.onFocusOut.value);
      r.objects.push(o);
      r.objectsByOffset.set(o.offset, o);
      if (o.type === ObjType.PAGE) r.pages.push(o);
    }
  }
  for (const o of r.objects) {
    if (o.parent !== NULL && o.parent !== o.offset) {
      const par = r.objectsByOffset.get(o.parent);
      if (par) par.children.push(o.offset);
    }
  }
  r.valid = true;
  return r;
}

// Returns a list of image labels -> PNG buffers for a parsed RCO.
export function rcoImages(parsed, buf) {
  const out = [];
  const used = new Map();
  for (const im of parsed.images) {
    if (!im.offset || im.size <= 0 || im.offset + im.size > buf.length) continue;
    let name = im.name || `img_${im.entryOffset.toString(16)}`;
    name = name.replace(/[^A-Za-z0-9_.-]/g, '_');
    const count = used.get(name) || 0;
    used.set(name, count + 1);
    if (count) name += `_${count}`;
    out.push({
      name, file: name + '.png',
      data: buf.subarray(im.offset, im.offset + im.size),
      width: im.width, height: im.height,
      entryOffset: im.entryOffset, sourceOffset: im.offset,
    });
  }
  return out;
}
