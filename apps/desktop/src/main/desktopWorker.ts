import { Worker } from 'node:worker_threads';

// Load only built-in Node modules on the worker. No Electron APIs, live
// database handles or user-supplied executable code cross this boundary.
type Work =
  | { kind: 'hash'; files: string[] }
  | { kind: 'verify' | 'pack'; file: string }
  | { kind: 'export'; file: string; destination: string };
export function desktopWork(work: Work, signal?: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(source, { eval: true, workerData: work });
    const cancel = () => {
      void worker.terminate();
      reject(new Error('Operation cancelled.'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal?.removeEventListener('abort', cancel);
      reject(new Error('The desktop worker stopped before completing the operation.'));
    });
  });
}

const source = String.raw`
const { workerData: job, parentPort } = require('node:worker_threads');
const fs = require('node:fs'),
  path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const block = 1024 * 1024;
function digest(b) {
  return createHash('sha256').update(b).digest('hex');
}
function walk(file, use) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(block);
    let n;
    while ((n = fs.readSync(fd, buf, 0, block, null))) use(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}
function checksum(file) {
  const hash = createHash('sha256');
  walk(file, (b) => hash.update(b));
  return hash.digest('hex');
}
function check(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA quick_check').all();
    if (rows.length !== 1 || rows[0].quick_check !== 'ok') throw new Error('Snapshot integrity check failed.');
  } finally {
    db.close();
  }
}
function publish(target, produce, verify) {
  const tmp = target + '.' + randomUUID() + '.partial';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      produce(fd);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (verify) verify(tmp);
    fs.linkSync(tmp, target);
    if (process.platform !== 'win32') {
      const dir = fs.openSync(path.dirname(target), 'r');
      try {
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
function run() {
  if (job.kind === 'hash') return job.files.map(checksum);
  const folder = path.dirname(job.file);
  const pool = path.join(folder, 'blocks');
  function read(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid recovery block.');
    const blob = gunzipSync(fs.readFileSync(path.join(pool, id + '.gz')), { maxOutputLength: block });
    if (digest(blob) !== id) throw new Error('Damaged recovery block. The live library was left unchanged.');
    return blob;
  }
  if (job.kind === 'export') {
    const manifest = JSON.parse(fs.readFileSync(job.file, 'utf8'));
    if (manifest.version !== 1 || !Array.isArray(manifest.blocks)) throw new Error('Unknown snapshot format.');
    const hash = createHash('sha256');
    publish(
      job.destination,
      (fd) => {
        for (const id of manifest.blocks) {
          const b = read(id);
          hash.update(b);
          fs.writeFileSync(fd, b);
        }
        if (hash.digest('hex') !== manifest.sha256) throw new Error('Snapshot checksum mismatch.');
      },
      check,
    );
    return [];
  }
  check(job.file);
  if (job.kind === 'verify') return [];
  fs.mkdirSync(pool, { recursive: true, mode: 0o700 });
  const blocks = [],
    hash = createHash('sha256');
  walk(job.file, (b) => {
    const id = digest(b),
      dest = path.join(pool, id + '.gz');
    if (!fs.existsSync(dest)) publish(dest, (fd) => fs.writeFileSync(fd, gzipSync(b, { level: 3 })));
    read(id);
    hash.update(b);
    blocks.push(id);
  });
  const manifest = { version: 1, blocks, sha256: hash.digest('hex'), bytes: fs.statSync(job.file).size };
  publish(job.file.replace(/\.sqlite\.partial$/, '.snapshot.json'), (fd) =>
    fs.writeFileSync(fd, JSON.stringify(manifest)),
  );
  return [];
}
parentPort.postMessage(run());
`;
