import { DocketError } from "./util.ts";

const MAX_VERSION = 10;
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const QUIET = 4;
const FINDER_LIKE = [
  [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0],
  [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1],
];

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

type Grid = { size: number; dark: Uint8Array; fixed: Uint8Array };

function rawModules(version: number): number {
  let n = (16 * version + 128) * version + 64;
  if (version === 1) return n;
  const align = Math.floor(version / 7) + 2;
  n -= (25 * align - 10) * align - 55;
  return version >= 7 ? n - 36 : n;
}

function eccPerBlock(version: number): number {
  return ECC_PER_BLOCK[version] ?? 0;
}

function blockCount(version: number): number {
  return BLOCKS[version] ?? 1;
}

function dataCodewords(version: number): number {
  return Math.floor(rawModules(version) / 8) - eccPerBlock(version) * blockCount(version);
}

function countBits(version: number): number {
  return version < 10 ? 8 : 16;
}

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMul(out[j] ?? 0, root) ^ (out[j + 1] ?? 0);
    }
    root = gfMul(root, 0x02);
  }
  return out;
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  const out = new Array<number>(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ (out.shift() ?? 0);
    out.push(0);
    divisor.forEach((coef, i) => {
      out[i] = (out[i] ?? 0) ^ gfMul(coef, factor);
    });
  }
  return out;
}

function encode(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  const capacity = dataCodewords(version) * 8;
  put(0b0100, 4);
  put(bytes.length, countBits(version));
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; out.length < capacity / 8; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

function withEcc(data: number[], version: number): number[] {
  const blocks = blockCount(version);
  const ecc = eccPerBlock(version);
  const raw = Math.floor(rawModules(version) / 8);
  const short = blocks - (raw % blocks);
  const shortLength = Math.floor(raw / blocks);
  const divisor = rsDivisor(ecc);
  const list: number[][] = [];
  let k = 0;
  for (let i = 0; i < blocks; i++) {
    const block = data.slice(k, k + shortLength - ecc + (i < short ? 0 : 1));
    k += block.length;
    const remainder = rsRemainder(block, divisor);
    if (i < short) block.push(0);
    list.push([...block, ...remainder]);
  }
  const out: number[] = [];
  for (let i = 0; i <= shortLength; i++) {
    list.forEach((block, j) => {
      if (i !== shortLength - ecc || j >= short) out.push(block[i] ?? 0);
    });
  }
  return out;
}

function set(g: Grid, x: number, y: number, dark: boolean): void {
  if (x < 0 || y < 0 || x >= g.size || y >= g.size) return;
  g.dark[y * g.size + x] = dark ? 1 : 0;
  g.fixed[y * g.size + x] = 1;
}

function isDark(g: Grid, x: number, y: number): boolean {
  return g.dark[y * g.size + x] === 1;
}

function alignPositions(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

function drawPatterns(g: Grid, version: number): void {
  const n = g.size;
  for (let i = 0; i < n; i++) {
    set(g, 6, i, i % 2 === 0);
    set(g, i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [n - 4, 3],
    [3, n - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(g, cx + dx, cy + dy, d !== 2 && d !== 4);
      }
    }
  }
  const align = alignPositions(version, n);
  const last = align.length - 1;
  align.forEach((ay, i) => {
    align.forEach((ax, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(g, ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    });
  });
  drawFormat(g, 0);
  if (version < 7) return;
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = n - 11 + (i % 3);
    const b = Math.floor(i / 3);
    set(g, a, b, dark);
    set(g, b, a, dark);
  }
}

function drawFormat(g: Grid, mask: number): void {
  const n = g.size;
  let rem = mask;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((mask << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(g, 8, i, bit(i));
  set(g, 8, 7, bit(6));
  set(g, 8, 8, bit(7));
  set(g, 7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(g, 14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(g, n - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(g, 8, n - 15 + i, bit(i));
  set(g, 8, n - 8, true);
}

function drawData(g: Grid, codewords: number[]): void {
  const n = g.size;
  let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < n; vert++) {
      const y = upward ? n - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (g.fixed[y * n + x] === 1 || i >= codewords.length * 8) continue;
        g.dark[y * n + x] = ((codewords[i >>> 3] ?? 0) >>> (7 - (i & 7))) & 1;
        i++;
      }
    }
  }
}

function masked(g: Grid, mask: number): Grid {
  const out: Grid = { size: g.size, dark: g.dark.slice(), fixed: g.fixed.slice() };
  const flip = MASKS[mask] ?? (() => false);
  for (let y = 0; y < g.size; y++) {
    for (let x = 0; x < g.size; x++) {
      const i = y * g.size + x;
      if (out.fixed[i] === 0 && flip(x, y)) out.dark[i] = out.dark[i] === 1 ? 0 : 1;
    }
  }
  drawFormat(out, mask);
  return out;
}

function lineScore(line: number[]): number {
  let score = 0;
  let run = 1;
  for (let i = 1; i <= line.length; i++) {
    if (i < line.length && line[i] === line[i - 1]) {
      run++;
      continue;
    }
    if (run >= 5) score += run - 2;
    run = 1;
  }
  for (let i = 0; i + 11 <= line.length; i++) {
    if (FINDER_LIKE.some((p) => p.every((v, k) => line[i + k] === v))) score += 40;
  }
  return score;
}

function penalty(g: Grid): number {
  const n = g.size;
  let score = 0;
  for (let i = 0; i < n; i++) {
    const row: number[] = [];
    const col: number[] = [];
    for (let j = 0; j < n; j++) {
      row.push(isDark(g, j, i) ? 1 : 0);
      col.push(isDark(g, i, j) ? 1 : 0);
    }
    score += lineScore(row) + lineScore(col);
  }
  let dark = 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (isDark(g, x, y)) dark++;
      if (x === n - 1 || y === n - 1) continue;
      const c = isDark(g, x, y);
      if (c === isDark(g, x + 1, y) && c === isDark(g, x, y + 1) && c === isDark(g, x + 1, y + 1)) score += 3;
    }
  }
  const total = n * n;
  return score + (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
}

export function qrModules(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (version <= MAX_VERSION && 4 + countBits(version) + bytes.length * 8 > dataCodewords(version) * 8) version++;
  if (version > MAX_VERSION) throw new DocketError(`too long for a QR code: ${bytes.length} bytes`);
  const size = version * 4 + 17;
  const base: Grid = { size, dark: new Uint8Array(size * size), fixed: new Uint8Array(size * size) };
  drawPatterns(base, version);
  drawData(base, withEcc(encode(bytes, version), version));
  let best = masked(base, 0);
  let bestScore = penalty(best);
  for (let mask = 1; mask < MASKS.length; mask++) {
    const g = masked(base, mask);
    const score = penalty(g);
    if (score >= bestScore) continue;
    best = g;
    bestScore = score;
  }
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => isDark(best, x, y)));
}

export function qrSvg(text: string): string {
  const modules = qrModules(text);
  const n = modules.length + QUIET * 2;
  let path = "";
  modules.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      let end = x;
      while (row[end + 1]) end++;
      path += `M${x + QUIET} ${y + QUIET}h${end - x + 1}v1h-${end - x + 1}z`;
      x = end;
    }
  });
  return `<svg class="qr" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="Pairing QR code"><rect width="${n}" height="${n}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
