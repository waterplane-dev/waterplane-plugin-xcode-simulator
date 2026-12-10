/**
 * The "All at once" picture: every device's screen side by side in one grid, so the tile's one picture (and the
 * desktop's history of it, the time-travel slider) covers all of them at once. No dependencies: sips turns each
 * screenshot into an uncompressed BMP, this module reads those, lays them out and writes one BMP, and sips turns
 * that into the JPEG the tile shows.
 */

/** The grid's background and an unreadable screen's cell (dark grey), as [r, g, b]. */
export const BACKGROUND = [17, 17, 17];
export const MISSING = [48, 48, 48];
/** Pixels between cells and around the grid. */
export const GAP = 12;
/** The box the grid is laid out to fill best: about a phone's portrait sheet. */
const BOX_W = 1000, BOX_H = 1250;
const MAX_SIDE = 8192;

const shiftOf = (mask) => { let s = 0; while (s < 32 && !((mask >>> s) & 1)) s++; return s; };
const widthOf = (mask, s) => { let n = 0; while (n + s < 32 && ((mask >>> (s + n)) & 1)) n++; return n; };

/**
 * A BMP as sips writes it (BITMAPINFOHEADER or V4/V5; 24 or 32 bits; BI_RGB or BI_BITFIELDS; top-down or bottom-up)
 * to { w, h, rgb } with `rgb` w*h*3 bytes, top row first. Null for anything else.
 */
export function parseBmp(buf) {
  try {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
    if (b.length < 54 || b[0] !== 0x42 || b[1] !== 0x4d) return null;
    const off = b.readUInt32LE(10), hdr = b.readUInt32LE(14);
    const w = b.readInt32LE(18), hRaw = b.readInt32LE(22), bpp = b.readUInt16LE(28), comp = b.readUInt32LE(30);
    const h = Math.abs(hRaw), topDown = hRaw < 0;
    if (hdr < 40 || w <= 0 || h <= 0 || w > MAX_SIDE || h > MAX_SIDE || (bpp !== 24 && bpp !== 32)) return null;
    let masks = [0x00ff0000, 0x0000ff00, 0x000000ff];
    if (comp === 3 && bpp === 32) {
      // V4/V5 carry the masks in the header; a 40-byte header puts them right after it.
      const at = hdr >= 52 ? 54 : 14 + hdr;
      masks = [b.readUInt32LE(at), b.readUInt32LE(at + 4), b.readUInt32LE(at + 8)];
    } else if (comp !== 0) return null;
    const stride = Math.ceil((w * bpp) / 32) * 4;
    if (off + stride * h > b.length) return null;
    const fields = masks.map((m) => { const s = shiftOf(m); return { m, s, max: (2 ** widthOf(m, s)) - 1 || 1 }; });
    const rgb = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      const row = off + (topDown ? y : h - 1 - y) * stride;
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 3;
        if (bpp === 24) { const p = row + x * 3; rgb[o] = b[p + 2]; rgb[o + 1] = b[p + 1]; rgb[o + 2] = b[p]; continue; }
        const v = b.readUInt32LE(row + x * 4);
        for (let c = 0; c < 3; c++) { const f = fields[c]; rgb[o + c] = Math.round((((v & f.m) >>> f.s) * 255) / f.max); }
      }
    }
    return { w, h, rgb };
  } catch { return null; }
}

/** { w, h, rgb } (top row first) to a 24-bit bottom-up BMP with a BITMAPINFOHEADER. */
export function writeBmp({ w, h, rgb }) {
  const stride = Math.ceil((w * 3) / 4) * 4;
  const size = 54 + stride * h;
  const b = Buffer.alloc(size);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28);
  b.writeUInt32LE(stride * h, 34); b.writeInt32LE(2835, 38); b.writeInt32LE(2835, 42);
  for (let y = 0; y < h; y++) {
    const row = 54 + (h - 1 - y) * stride;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3, p = row + x * 3;
      b[p] = rgb[i + 2]; b[p + 1] = rgb[i + 1]; b[p + 2] = rgb[i];
    }
  }
  return b;
}

/**
 * Columns for `n` cells of `cw`×`ch`: the count whose grid, scaled into the portrait box, shows the cells largest
 * (fewer columns on a tie). { cols, rows }.
 */
export function gridShape(n, cw, ch) {
  let best = { cols: 1, rows: Math.max(1, n), scale: -1 };
  for (let cols = 1; cols <= Math.max(1, n); cols++) {
    const rows = Math.ceil(n / cols);
    const gw = cols * cw + (cols + 1) * GAP, gh = rows * ch + (rows + 1) * GAP;
    const scale = Math.min(BOX_W / gw, BOX_H / gh);
    if (scale > best.scale + 1e-9) best = { cols, rows, scale };
  }
  return { cols: best.cols, rows: best.rows };
}

/**
 * The grid: `images` in order, left to right then down, each centred in a cell as large as the largest; a null
 * image is a grey cell (that screen could not be read). Null when there is no image at all.
 */
export function composeGrid(images) {
  const real = images.filter(Boolean);
  if (!images.length || !real.length) return null;
  const cw = Math.max(...real.map((i) => i.w)), ch = Math.max(...real.map((i) => i.h));
  const { cols, rows } = gridShape(images.length, cw, ch);
  const w = cols * cw + (cols + 1) * GAP, h = rows * ch + (rows + 1) * GAP;
  const rgb = Buffer.alloc(w * h * 3);
  for (let p = 0; p < w * h; p++) rgb.set(BACKGROUND, p * 3);
  images.forEach((img, k) => {
    const cx = GAP + (k % cols) * (cw + GAP), cy = GAP + Math.floor(k / cols) * (ch + GAP);
    if (!img) {
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) rgb.set(MISSING, ((cy + y) * w + cx + x) * 3);
      return;
    }
    const ox = cx + Math.floor((cw - img.w) / 2), oy = cy + Math.floor((ch - img.h) / 2);
    for (let y = 0; y < img.h; y++) img.rgb.copy(rgb, ((oy + y) * w + ox) * 3, y * img.w * 3, (y + 1) * img.w * 3);
  });
  return { w, h, rgb };
}
