// Zero-dependency QR Code encoder (byte mode, error correction level L, versions 1-5).
// Max payload is 106 UTF-8 bytes, enough for Taskmaster pairing URLs.

const VERSIONS = [
  { version: 1, size: 21, dataCodewords: 19, eccCodewords: 7, align: [] },
  { version: 2, size: 25, dataCodewords: 34, eccCodewords: 10, align: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, eccCodewords: 15, align: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, eccCodewords: 20, align: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, eccCodewords: 26, align: [6, 30] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  return a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0;
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const c = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], c);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, eccLen) {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Array(eccLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    for (let i = 0; i < eccLen - 1; i++) rem[i] = rem[i + 1];
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < eccLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

function encodeDataCodewords(bytes, dataCodewords) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const totalBits = dataCodewords * 8;
  const terminator = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  let pad = 0xec;
  while (out.length < dataCodewords) {
    out.push(pad);
    pad = pad === 0xec ? 0x11 : 0xec;
  }
  return out;
}

function maskBit(mask, row, col) {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: return false;
  }
}

function formatBits(mask) {
  const data = (1 << 3) | mask; // ECC level L = 01
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function formatPositions(size) {
  const pos = [];
  for (let i = 0; i < 6; i++) pos.push([8, i]);
  pos.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) pos.push([14 - i, 8]);
  for (let i = 0; i < 8; i++) pos.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) pos.push([8, size - 15 + i]);
  pos.push([8, size - 8]);
  return pos;
}

function setFormatModules(modules, mask) {
  const size = modules.length;
  const bits = formatBits(mask);
  const bit = (i) => (bits >>> i) & 1;
  const set = (x, y, v) => { modules[y][x] = !!v; };

  for (let i = 0; i < 6; i++) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true);
}

function drawFunctionPatterns(ver, modules, isFunc) {
  const size = ver.size;
  const set = (x, y, v) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y][x] = !!v;
    isFunc[y][x] = true;
  };

  for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const inside = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const dark = inside && (
          dx === 0 || dx === 6 || dy === 0 || dy === 6 ||
          (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4)
        );
        set(ox + dx, oy + dy, dark);
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }

  for (const cy of ver.align) {
    for (const cx of ver.align) {
      const overlapsFinder =
        (cx === 6 && cy === 6) ||
        (cx === 6 && cy === size - 7) ||
        (cx === size - 7 && cy === 6);
      if (overlapsFinder) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  for (const [x, y] of formatPositions(size)) set(x, y, false);
}

function placeCodewords(modules, isFunc, codewords) {
  const size = modules.length;
  const bits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  }
  let idx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y][x]) {
          modules[y][x] = idx < bits.length ? bits[idx] === 1 : false;
          idx++;
        }
      }
    }
  }
}

function penaltyScore(m) {
  const n = m.length;
  let score = 0;

  for (let y = 0; y < n; y++) {
    let run = 1;
    for (let x = 1; x < n; x++) {
      if (m[y][x] === m[y][x - 1]) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let x = 0; x < n; x++) {
    let run = 1;
    for (let y = 1; y < n; y++) {
      if (m[y][x] === m[y - 1][x]) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }

  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const v = m[y][x];
      if (v === m[y][x + 1] && v === m[y + 1][x] && v === m[y + 1][x + 1]) score += 3;
    }
  }

  const pattern = [1, 0, 1, 1, 1, 0, 1];
  const countPattern = (line) => {
    let count = 0;
    for (let i = 0; i + 7 <= n; i++) {
      let match = true;
      for (let j = 0; j < 7; j++) {
        if (line[i + j] !== pattern[j]) { match = false; break; }
      }
      if (!match) continue;
      let lightBefore = i >= 4;
      for (let j = i - 4; lightBefore && j < i; j++) if (line[j]) lightBefore = false;
      let lightAfter = i + 11 <= n;
      for (let j = i + 7; lightAfter && j < i + 11; j++) if (line[j]) lightAfter = false;
      if (lightBefore || lightAfter) count++;
    }
    return count;
  };

  for (let y = 0; y < n; y++) score += 40 * countPattern(m[y]);
  for (let x = 0; x < n; x++) {
    const col = new Array(n);
    for (let y = 0; y < n; y++) col[y] = m[y][x] ? 1 : 0;
    score += 40 * countPattern(col);
  }

  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const percent = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

export function encodeQr(text) {
  const bytes = new TextEncoder().encode(text);
  let ver = null;
  for (const candidate of VERSIONS) {
    if (bytes.length <= candidate.dataCodewords - 2) {
      ver = candidate;
      break;
    }
  }
  if (!ver) {
    throw new Error("QR payload too long (max 106 UTF-8 bytes for this encoder)");
  }

  const data = encodeDataCodewords(bytes, ver.dataCodewords);
  const ecc = rsEncode(data, ver.eccCodewords);
  const codewords = data.concat(ecc);

  const size = ver.size;
  const base = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
  drawFunctionPatterns(ver, base, isFunc);
  placeCodewords(base, isFunc, codewords);

  const formatCells = new Set(formatPositions(size).map(([x, y]) => `${x},${y}`));
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, y) =>
      row.map((val, x) => {
        if (isFunc[y][x] || formatCells.has(`${x},${y}`)) return val;
        return maskBit(mask, y, x) ? !val : val;
      })
    );
    setFormatModules(candidate, mask);
    const score = penaltyScore(candidate);
    if (!best || score < best.score) best = { score, modules: candidate };
  }

  return { size, modules: best.modules };
}

export function renderTerminalQr(modules, border = 4) {
  const n = modules.length;
  const total = n + border * 2;
  const dark = (x, y) => {
    const mx = x - border;
    const my = y - border;
    return mx >= 0 && my >= 0 && mx < n && my < n && modules[my][mx];
  };
  const lines = [];
  for (let y = 0; y < total; y += 2) {
    let line = "";
    for (let x = 0; x < total; x++) {
      const top = dark(x, y);
      const bottom = y + 1 < total ? dark(x, y + 1) : false;
      if (top && bottom) line += "█";
      else if (top) line += "▀";
      else if (bottom) line += "▄";
      else line += " ";
    }
    lines.push(`\x1b[30m\x1b[107m${line}\x1b[0m`);
  }
  return lines.join("\n");
}

export function renderSvgQr(modules, border = 4) {
  const n = modules.length;
  const total = n + border * 2;
  let path = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (modules[y][x]) path += `M${x + border},${y + border}h1v1h-1z`;
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">`,
    `<rect width="${total}" height="${total}" fill="#ffffff"/>`,
    `<path d="${path}" fill="#000000"/>`,
    `</svg>`,
    "",
  ].join("\n");
}
