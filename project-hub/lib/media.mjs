import fs from 'node:fs';

const MAX_MOOV = 128 * 1024 * 1024;

function readAt(fd, pos, len) { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return n === len ? b : b.subarray(0, n); }

function findMoov(fd, size) {
  let pos = 0;
  while (pos + 8 <= size) {
    const h = readAt(fd, pos, 16); if (h.length < 8) return null;
    let len = h.readUInt32BE(0); const type = h.toString('latin1', 4, 8); let head = 8;
    if (len === 1) { if (h.length < 16) return null; len = Number(h.readBigUInt64BE(8)); head = 16; }
    else if (len === 0) len = size - pos;
    if (len < head) return null;
    if (type === 'moov') { if (len > MAX_MOOV) return null; return readAt(fd, pos + head, len - head); }
    pos += len;
  }
  return null;
}

function* boxes(buf, start = 0, end = buf.length) {
  let p = start;
  while (p + 8 <= end) {
    let len = buf.readUInt32BE(p); const type = buf.toString('latin1', p + 4, p + 8); let head = 8;
    if (len === 1) { if (p + 16 > end) return; len = Number(buf.readBigUInt64BE(p + 8)); head = 16; }
    else if (len === 0) len = end - p;
    if (len < head || p + len > end) return;
    yield { type, start: p + head, end: p + len };
    p += len;
  }
}
const child = (buf, box, type) => { for (const b of boxes(buf, box.start, box.end)) if (b.type === type) return b; return null; };
const descend = (buf, box, ...types) => { let b = box; for (const t of types) { b = b && child(buf, b, t); } return b; };

function niceFps(f) {
  for (const n of [24, 30, 60, 120]) { const ntsc = n * 1000 / 1001; if (Math.abs(f - ntsc) < 0.005) return Math.round(ntsc * 1000) / 1000; }
  return Math.round(f * 1000) / 1000;
}

export function videoInfo(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const moov = findMoov(fd, size); if (!moov) return null;
    const root = { start: 0, end: moov.length };
    for (const trak of boxes(moov, root.start, root.end)) {
      if (trak.type !== 'trak') continue;
      const mdia = child(moov, trak, 'mdia'); if (!mdia) continue;
      const hdlr = child(moov, mdia, 'hdlr'); if (!hdlr || moov.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue;
      const mdhd = child(moov, mdia, 'mdhd'); if (!mdhd) continue;
      const v = moov[mdhd.start];
      const timescale = v === 1 ? moov.readUInt32BE(mdhd.start + 20) : moov.readUInt32BE(mdhd.start + 12);
      const mdur = v === 1 ? Number(moov.readBigUInt64BE(mdhd.start + 24)) : moov.readUInt32BE(mdhd.start + 16);
      const stts = descend(moov, mdia, 'minf', 'stbl', 'stts'); if (!stts || !timescale) continue;
      const n = moov.readUInt32BE(stts.start + 4);
      let frames = 0; const deltas = new Map();
      for (let i = 0; i < n; i++) {
        const o = stts.start + 8 + i * 8; if (o + 8 > stts.end) break;
        const cnt = moov.readUInt32BE(o), d = moov.readUInt32BE(o + 4);
        frames += cnt; if (d) deltas.set(d, (deltas.get(d) || 0) + cnt);
      }
      if (!frames || !deltas.size) continue;
      const main = [...deltas.entries()].sort((a, b) => b[1] - a[1])[0];

      const vfr = [...deltas.values()].filter(c => c > 1).length > 1;
      return { fps: niceFps(timescale / main[0]), frames, duration: mdur / timescale, 可变帧率: vfr };
    }
    return null;
  } catch { return null; } finally { if (fd != null) try { fs.closeSync(fd); } catch {} }
}
