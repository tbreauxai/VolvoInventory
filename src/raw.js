import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { safeFilePart } from './util.js';

export function saveRawPage({ config, pollId, url, status, body, fetchedAt, index, sha }) {
  const day = fetchedAt.slice(0, 10);
  const dir = path.join(config.storage.rawDir, day, `poll-${pollId}`);
  fs.mkdirSync(dir, { recursive: true });

  let namePart = 'page';
  try {
    const parsed = new URL(url);
    namePart = `${parsed.pathname}${parsed.search}`;
  } catch {
    // keep the fallback name
  }

  const filename = `${String(index).padStart(2, '0')}-${safeFilePart(namePart) || 'page'}.html.gz`;
  const filePath = path.join(dir, filename);
  const compressed = zlib.gzipSync(Buffer.from(body, 'utf8'), { level: 6 });
  fs.writeFileSync(filePath, compressed);

  return {
    path: path.relative(config.paths.root, filePath),
    gzipBytes: compressed.length,
    htmlBytes: Buffer.byteLength(body, 'utf8'),
    sha256: sha,
    status,
  };
}

export function readRawPage(config, relativePath) {
  const root = path.resolve(config.storage.rawDir);
  const absolute = path.resolve(config.paths.root, relativePath);
  if (!absolute.startsWith(`${root}${path.sep}`) && absolute !== root) {
    throw new Error('Refusing to read a file outside the raw HTML directory');
  }
  return zlib.gunzipSync(fs.readFileSync(absolute)).toString('utf8');
}

export function pruneRawDirectories({ config, cutoffIso }) {
  const root = config.storage.rawDir;
  if (!fs.existsSync(root)) return { removed: 0 };
  let removed = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
    if (entry.name < cutoffIso.slice(0, 10)) {
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
      removed += 1;
    }
  }
  return { removed };
}
