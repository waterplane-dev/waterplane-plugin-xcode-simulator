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
/** A label's text colour (light grey). */
export const INK = [220, 220, 220];

/**
 * X11's 6x13 bold bitmap font (misc-misc 6x13B.bdf, "Public domain font. Share and enjoy."), ASCII 32..126:
 * 13 rows of one byte each per glyph, top row first, bit 7 the leftmost of its 6 columns.
 */
const FONT = "00000000000000000000000000000030303030303030003000000000d8d8d800000000000000000000007878fc78fc78780000000000003078f0783c\
783000000000006cfc7818306078fcd800000000000060f0f060fcd87c00000000303030000000000000000000183030606060606030301800006030\
3018181818183030600000000000cc78fc78cc00000000000000003030fc30300000000000000000000000000038306000000000000000fc00000000\
00000000000000000000003078300000000c0c1818306060c0c0000000003078cccccccccc7830000000003070f03030303030fc0000000078cccc0c\
183060c0fc00000000fc0c1830780c0ccc78000000001818387858d8fc181800000000fcc0c0f8ec0c0ccc78000000003860c0c0f8eccccc78000000\
00fc0c181830306060600000000078cccccc78cccccc780000000078ccccdc7c0c0c1870000000000030783000003078300000000000003078300000\
3830600000000c183060c06030180c00000000000000fc0000fc000000000000c06030180c183060c00000000078cccc0c18303000300000000078cc\
ccdcfcfcf8c07c000000003078ccccccfccccccc00000000f86c6c6c786c6c6cf80000000078ccc0c0c0c0c0cc7800000000f86c6c6c6c6c6c6cf800\
000000fcc0c0c0f8c0c0c0fc00000000fcc0c0c0f8c0c0c0c00000000078ccc0c0c0dccccc7800000000ccccccccfccccccccc000000007830303030\
30303078000000003c0c0c0c0c0c0ccc7800000000ccccd8f0e0f0d8cccc00000000c0c0c0c0c0c0c0c0fc00000000ccccfcfcfccccccccc00000000\
ccececfcfcdcdccccc0000000078cccccccccccccc7800000000f8ccccccf8c0c0c0c00000000078ccccccccccccfc780c000000f8ccccccf8f0d8cc\
cc0000000078ccc0c0780c0ccc7800000000fc303030303030303000000000cccccccccccccccc7800000000cccccccc787878303000000000cccccc\
ccfcfcfcfccc00000000cccc7878307878cccc00000000cccc7878303030303000000000fc0c1818306060c0fc000000786060606060606060607800\
0000c0c060603018180c0c00000078181818181818181818780000003078cc00000000000000000000000000000000000000fc000060300000000000\
00000000000000000000780c7cccdc6c00000000c0c0c0d8ecccccecd80000000000000078ccc0c0cc78000000000c0c0c6cdcccccdc6c0000000000\
000078ccfcc0c07800000000386c6060f860606060000000000000007cd8d870c078cc780000c0c0c0d8eccccccccc00000000303000703030303078\
000000001818003818181818d8d8700000c0c0c0d8f0e0f0d8cc0000000070303030303030307800000000000000f8fcfcfcfccc00000000000000d8\
eccccccccc0000000000000078cccccccc7800000000000000d8ecccecd8c0c0c000000000006cdcccdc6c0c0c0c0000000000d8ecc0c0c0c0000000\
0000000078cc7018cc7800000000006060f86060606c3800000000000000ccccccccdc6c00000000000000cccccc78783000000000000000ccccfcfc\
fc4800000000000000cc78303078cc00000000000000ccccccdc6c0ccc780000000000fc183060c0fc0000003860606030e030606060380000003030\
30303030303030000000e0303030603860303030e000000068f8900000000000000000";
export const GLYPH_W = 6, GLYPH_H = 13;

/** A name in the font's ASCII: curly quotes plain, accents dropped, anything else "?"; cut to `max` with "..". */
export function labelText(name, max) {
  const plain = String(name ?? "").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "?").trim();
  if (max < 1) return "";
  return plain.length <= max ? plain : `${plain.slice(0, Math.max(0, max - 2))}..`.slice(0, max);
}

/** Draws ASCII `text` into the canvas at (x, y), each font pixel `scale`×`scale`. */
function drawText(canvas, x, y, text, scale, color) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 33 || code > 126) continue;
    const at = (code - 32) * GLYPH_H * 2;
    for (let r = 0; r < GLYPH_H; r++) {
      const bits = parseInt(FONT.slice(at + r * 2, at + r * 2 + 2), 16);
      for (let c = 0; c < GLYPH_W; c++) {
        if (!(bits & (0x80 >> c))) continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          const px = x + (i * GLYPH_W + c) * scale + dx, py = y + r * scale + dy;
          if (px >= 0 && py >= 0 && px < canvas.w && py < canvas.h) canvas.rgb.set(color, (py * canvas.w + px) * 3);
        }
      }
    }
  }
}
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
 * The grid: `images` in order, left to right then down, each centred in a cell as large as the largest, with its
 * name from `labels` (same order) in a strip under it; a null image is a grey cell (that screen could not be
 * read). Null when there is no image at all.
 */
export function composeGrid(images, labels = []) {
  const real = images.filter(Boolean);
  if (!images.length || !real.length) return null;
  const cw = Math.max(...real.map((i) => i.w)), sh = Math.max(...real.map((i) => i.h));
  const scale = cw >= 300 ? 2 : 1;
  const strip = labels.length ? GLYPH_H * scale + 8 : 0;
  const ch = sh + strip;
  const { cols, rows } = gridShape(images.length, cw, ch);
  const w = cols * cw + (cols + 1) * GAP, h = rows * ch + (rows + 1) * GAP;
  const rgb = Buffer.alloc(w * h * 3);
  for (let p = 0; p < w * h; p++) rgb.set(BACKGROUND, p * 3);
  images.forEach((img, k) => {
    const cx = GAP + (k % cols) * (cw + GAP), cy = GAP + Math.floor(k / cols) * (ch + GAP);
    if (labels[k] != null) {
      const text = labelText(labels[k], Math.floor(cw / (GLYPH_W * scale)));
      drawText({ w, h, rgb }, cx + Math.floor((cw - text.length * GLYPH_W * scale) / 2), cy + sh + 4, text, scale, INK);
    }
    if (!img) {
      for (let y = 0; y < sh; y++) for (let x = 0; x < cw; x++) rgb.set(MISSING, ((cy + y) * w + cx + x) * 3);
      return;
    }
    const ox = cx + Math.floor((cw - img.w) / 2), oy = cy + Math.floor((sh - img.h) / 2);
    for (let y = 0; y < img.h; y++) img.rgb.copy(rgb, ((oy + y) * w + ox) * 3, y * img.w * 3, (y + 1) * img.w * 3);
  });
  return { w, h, rgb };
}
