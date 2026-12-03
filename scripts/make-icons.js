import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSq));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function insideRounded(nx, ny, radius) {
  if (nx < 0 || ny < 0 || nx > 1 || ny > 1) return false;
  const cx = nx < radius ? radius : nx > 1 - radius ? 1 - radius : nx;
  const cy = ny < radius ? radius : ny > 1 - radius ? 1 - radius : ny;
  return nx === cx || ny === cy || Math.hypot(nx - cx, ny - cy) <= radius;
}

function colorAt(nx, ny) {
  const radius = 0.22;
  if (!insideRounded(nx, ny, radius)) return [0, 0, 0, 0];

  const a = [10, 37, 64];
  const b = [31, 84, 145];
  const t = Math.min(1, Math.max(0, (nx + ny) / 2));
  const bg = [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
    255,
  ];

  const thickness = 0.078;
  const left = distanceToSegment(nx, ny, 0.27, 0.29, 0.5, 0.73);
  const right = distanceToSegment(nx, ny, 0.73, 0.29, 0.5, 0.73);
  if (Math.min(left, right) <= thickness) return [255, 255, 255, 255];
  return bg;
}

function renderPng(size) {
  const scale = 4;
  const hi = size * scale;
  const pixels = Buffer.alloc((size * 4 + 1) * size);
  const samples = [];

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    pixels[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < scale; sy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          const nx = (x * scale + sx + 0.5) / hi;
          const ny = (y * scale + sy + 0.5) / hi;
          const [cr, cg, cb, ca] = colorAt(nx, ny);
          r += cr * (ca / 255);
          g += cg * (ca / 255);
          b += cb * (ca / 255);
          a += ca / 255;
        }
      }
      const count = scale * scale;
      const alpha = a / count;
      const offset = rowStart + 1 + x * 4;
      pixels[offset] = alpha > 0 ? Math.round(r / a) : 0;
      pixels[offset + 1] = alpha > 0 ? Math.round(g / a) : 0;
      pixels[offset + 2] = alpha > 0 ? Math.round(b / a) : 0;
      pixels[offset + 3] = Math.round(alpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(pixels, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const outDir = path.resolve('extension/icons');
fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = path.join(outDir, `icon${size}.png`);
  fs.writeFileSync(file, renderPng(size));
  console.log(`Wrote ${path.relative(process.cwd(), file)} (${size}x${size})`);
}

const pwaDir = path.resolve('public/icons');
fs.mkdirSync(pwaDir, { recursive: true });
for (const size of [180, 192, 512]) {
  const file = path.join(pwaDir, `icon-${size}.png`);
  fs.writeFileSync(file, renderPng(size));
  console.log(`Wrote ${path.relative(process.cwd(), file)} (${size}x${size})`);
}

// Bundle JSON configs as plain ES exports so Cloudflare Pages' older esbuild does not need `with { type: 'json' }`.
const siteJson = fs.readFileSync(path.resolve('config/site.json'), 'utf8').trim();
const sitesJson = fs.readFileSync(path.resolve('config/sites.json'), 'utf8').trim();
const configModule = `// Generated from config/site.json and config/sites.json by scripts/make-icons.js\nexport const siteConfig = ${siteJson};\nexport const siteRegistry = ${sitesJson};\n`;
fs.writeFileSync(path.resolve('cloudflare/generated-config.js'), configModule);
console.log('Wrote cloudflare/generated-config.js');
