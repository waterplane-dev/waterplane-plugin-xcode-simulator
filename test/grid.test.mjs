import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND, composeGrid, GAP, GLYPH_H, gridShape, INK, labelText, MISSING, parseBmp, writeBmp } from "../grid.mjs";

const img = (w, h, rgb) => ({ w, h, rgb: Buffer.alloc(w * h * 3).fill(0).map((_, i) => rgb[i % 3]) });
const px = (g, x, y) => [...g.rgb.subarray((y * g.w + x) * 3, (y * g.w + x) * 3 + 3)];

test("BMP: our own 24-bit write reads back the same; junk and odd formats are null", () => {
  const a = { w: 3, h: 2, rgb: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]) };
  assert.deepEqual(parseBmp(writeBmp(a)), a);
  assert.equal(parseBmp(Buffer.from("not a bmp")), null);
  const eight = writeBmp(a); eight.writeUInt16LE(8, 28);
  assert.equal(parseBmp(eight), null);
  assert.equal(parseBmp(writeBmp(a).subarray(0, 60)), null, "truncated");
});

test("grid shape: watches fill a portrait box in three columns; two make one row or one column by aspect", () => {
  assert.deepEqual(gridShape(7, 400, 488), { cols: 3, rows: 3 });
  assert.deepEqual(gridShape(1, 400, 488), { cols: 1, rows: 1 });
  assert.deepEqual(gridShape(2, 400, 100), { cols: 1, rows: 2 });
});

test("compose: cells as large as the largest, each centred, gaps in the background, a missing screen grey", () => {
  const g = composeGrid([img(4, 4, [255, 0, 0]), img(2, 2, [0, 0, 255]), null]);
  const { cols } = gridShape(3, 4, 4);
  assert.equal(g.w, cols * 4 + (cols + 1) * GAP);
  assert.deepEqual(px(g, 0, 0), BACKGROUND);
  assert.deepEqual(px(g, GAP, GAP), [255, 0, 0]);
  const c2 = cols > 1 ? [GAP + 4 + GAP, GAP] : [GAP, GAP + 4 + GAP];
  assert.deepEqual(px(g, c2[0], c2[1]), BACKGROUND, "the small one is centred, its cell's corner is background");
  assert.deepEqual(px(g, c2[0] + 1, c2[1] + 1), [0, 0, 255]);
  const c3 = cols > 2 ? [GAP + 2 * (4 + GAP), GAP] : cols === 2 ? [GAP, GAP + 4 + GAP] : [GAP, GAP + 2 * (4 + GAP)];
  assert.deepEqual(px(g, c3[0], c3[1]), MISSING);
  assert.equal(composeGrid([null, null]), null);
  assert.equal(composeGrid([]), null);
});

test("labels: plain ASCII, cut to fit with ..; drawn in the strip under each cell, also under a grey one", () => {
  assert.equal(labelText("Johannes’s iPhone", 40), "Johannes's iPhone");
  assert.equal(labelText("Apple Watch Series 12 (46mm)", 10), "Apple Wa..");
  assert.equal(labelText("Ünïcode ⌚", 20), "Unicode ?");
  const g = composeGrid([img(30, 4, [255, 0, 0]), null], ["AB", "C"]);
  const ch = 4 + GLYPH_H + 8;
  const { cols } = gridShape(2, 30, ch);
  assert.equal(g.h, Math.ceil(2 / cols) * ch + (Math.ceil(2 / cols) + 1) * GAP);
  const inkUnder = (cx, cy) => { const out = []; for (let y = cy + 4; y < cy + ch; y++) for (let x = cx; x < cx + 30; x++) out.push(px(g, x, y).join()); return out.includes(INK.join()); };
  const second = cols > 1 ? [GAP + 30 + GAP, GAP] : [GAP, GAP + ch + GAP];
  assert.ok(inkUnder(GAP, GAP) && inkUnder(...second), "a name under each cell");
  assert.deepEqual(px(g, second[0], second[1]), MISSING);
});
