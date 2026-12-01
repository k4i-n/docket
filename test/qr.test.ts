import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { qrModules, qrSvg } from "../src/qr.ts";

const LINK = "http://air.local:7420/pair?code=0123456789abcdef0123456789abcdef";

test("qr takes the smallest version that holds the text, up to version 10", () => {
  const side = (n: number) => qrModules("x".repeat(n)).length;
  assert.equal(side(14), 21);
  assert.equal(side(15), 25);
  assert.equal(side(84), 37);
  assert.equal(side(85), 41);
  assert.equal(side(107), 45);
  assert.equal(side(213), 57);
  assert.throws(() => qrModules("x".repeat(214)), /too long for a QR code: 214 bytes/);
});

test("qr draws the three finder patterns and the same level M format bits twice", () => {
  const m = qrModules(LINK);
  const n = m.length;
  const dark = (x: number, y: number) => m[y]?.[x] === true;
  for (const [x0, y0] of [
    [0, 0],
    [n - 7, 0],
    [0, n - 7],
  ] as const) {
    for (let dy = 0; dy < 7; dy++) {
      for (let dx = 0; dx < 7; dx++) {
        assert.equal(dark(x0 + dx, y0 + dy), Math.max(Math.abs(dx - 3), Math.abs(dy - 3)) !== 2);
      }
    }
  }
  const first: [number, number][] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  const second: [number, number][] = [
    ...Array.from({ length: 8 }, (_, i): [number, number] => [n - 1 - i, 8]),
    ...Array.from({ length: 7 }, (_, i): [number, number] => [8, n - 7 + i]),
  ];
  const read = (cells: [number, number][]) => cells.reduce((bits, [x, y], i) => bits | (Number(dark(x, y)) << i), 0);
  const bits = read(first);
  assert.equal(read(second), bits);
  assert.equal((bits ^ 0x5412) >>> 13, 0);
  assert.ok(dark(8, n - 8));
});

test("qr output stays the matrix a QR decoder read back as the link", () => {
  const rows = qrModules(LINK).map((r) => r.map((b) => (b ? "1" : "0")).join(""));
  assert.equal(
    createHash("sha256").update(rows.join("\n")).digest("hex"),
    "f731111078977f73b7752aaf2482f6398fefdd59fb6bce06094d98a254d76244",
  );
});

test("qr svg is black on white with a 4-module quiet zone", () => {
  const svg = qrSvg(LINK);
  assert.match(svg, /^<svg class="qr" viewBox="0 0 45 45" /);
  assert.match(svg, /<rect width="45" height="45" fill="#fff"\/><path d="M4 4h7v1h-7z/);
});
