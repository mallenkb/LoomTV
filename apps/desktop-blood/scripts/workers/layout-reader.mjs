// Point lookups for the two profile preferences kept by the LoomTV renderer.
// Opening LevelDB normally can take the writer lock, recover a log or create
// files. Read the active manifest and matching blocks without opening a DB.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const MiB = 1024 ** 2;
const check = ok => { if (!ok) throw new Error('Unavailable layout'); };

class Cursor {
  constructor(bytes) { this.bytes = bytes; this.at = 0; }
  get left() { return this.bytes.length - this.at; }
  take(n) {
    check(n >= 0 && n <= this.left);
    const at = this.at;
    this.at += n;
    return this.bytes.subarray(at, this.at);
  }
  number() {
    let n = 0;
    for (let scale = 1; scale <= 2 ** 49; scale *= 128) {
      const b = this.take(1)[0];
      n += (b & 127) * scale;
      if (!(b & 128)) { check(Number.isSafeInteger(n)); return n; }
    }
    check(false);
  }
  field() { return this.take(this.number()); }
}

// LevelDB stores a masked CRC32C over each physical record and table block.
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let j = 0; j < 8; j++) n = (n >>> 1) ^ ((n & 1) ? 0x82f63b78 : 0);
  return n;
});
function verify(bytes, expected) {
  let crc = -1;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 255] ^ (crc >>> 8);
  crc = ~crc;
  check((((crc >>> 15 | crc << 17) + 0xa282ead8) >>> 0) === expected);
}

function* records(bytes) {
  let parts;
  for (let pos = 0; pos < bytes.length; pos += 32768) {
    const block = new Cursor(bytes.subarray(pos, pos + 32768));
    while (block.left >= 7) {
      const crc = block.take(4).readUInt32LE();
      const size = block.take(2).readUInt16LE();
      const record = block.take(size + 1);
      const type = record[0];
      verify(record, crc);
      if (type === 1 || type === 2) { check(!parts); parts = []; }
      check(parts && type >= 1 && type <= 4);
      parts.push(record.subarray(1));
      if (type === 1 || type === 4) {
        yield new Cursor(parts.length === 1 ? parts[0] : Buffer.concat(parts));
        parts = null;
      }
    }
    check(block.take(block.left).every(b => b === 0));
  }
  check(!parts);
}

function manifest(bytes) {
  const tables = new Map();
  let log, previous;
  for (const edit of records(bytes)) {
    while (edit.left) {
      switch (edit.number()) {
        case 1: check(edit.field().equals(Buffer.from('leveldb.BytewiseComparator'))); break;
        case 2: log = edit.number(); break;
        case 3: case 4: edit.number(); break;
        case 5: edit.number(); edit.field(); break;
        case 6: edit.number(); tables.delete(edit.number()); break;
        case 7: {
          edit.number();
          const id = edit.number(), size = edit.number();
          const start = edit.field(), end = edit.field();
          check(start.length >= 8 && end.length >= 8);
          tables.set(id, { id, size, first: start.subarray(0, -8), last: end.subarray(0, -8) });
          break;
        }
        case 9: previous = edit.number(); break;
        default: check(false);
      }
    }
  }
  check(log !== undefined);
  return { log, previous, tables };
}

// Raw Snappy block, as used by LevelDB. Bound both the compressed input
// and expanded size before allocating or copying any data.
function inflate(bytes) {
  const input = new Cursor(bytes);
  const size = input.number();
  check(size <= 4 * MiB);
  const out = Buffer.alloc(size);
  let at = 0;
  while (input.left) {
    const tag = input.take(1)[0], kind = tag & 3, arg = tag >>> 2;
    if (!kind) {
      const n = 1 + (arg < 60 ? arg : input.take(arg - 59).readUIntLE(0, arg - 59));
      check(at + n <= size);
      input.take(n).copy(out, at);
      at += n;
    } else {
      const offset = kind === 1 ? ((arg >>> 3) << 8) + input.take(1)[0]
        : input.take(1 << (kind - 1)).readUIntLE(0, 1 << (kind - 1));
      const n = kind === 1 ? (arg & 7) + 4 : arg + 1;
      check(offset && offset <= at && at + n <= size);
      for (let j = 0; j < n; j++, at++) out[at] = out[at - offset];
    }
  }
  check(at === size);
  return out;
}

function* entries(table, handle) {
  const offset = handle.number(), size = handle.number();
  check(size <= 4 * MiB && offset + size + 5 <= table.length - 48);
  const block = table.subarray(offset, offset + size + 1);
  verify(block, table.readUInt32LE(offset + size + 1));
  check(block[size] <= 1);
  const data = block[size] ? inflate(block.subarray(0, size)) : block.subarray(0, size);
  const end = data.length - 4 * (1 + data.readUInt32LE(data.length - 4));
  check(end >= 0);
  const input = new Cursor(data.subarray(0, end));
  let key = Buffer.alloc(0);
  while (input.left) {
    const shared = input.number(), tail = input.number(), value = input.number();
    check(shared <= key.length && shared + tail <= 8192);
    key = Buffer.concat([key.subarray(0, shared), input.take(tail)]);
    check(key.length >= 8);
    yield [key.subarray(0, -8), key.readBigUInt64LE(key.length - 8), input.take(value)];
  }
}

function tableLookup(table, key, accept) {
  check(table.readBigUInt64LE(table.length - 8) === 0xdb4775248b80fb57n);
  const footer = new Cursor(table.subarray(-48));
  footer.number(); footer.number();
  for (const [last, , handle] of entries(table, footer)) {
    if (key.compare(last) > 0) continue;
    for (const [id, tag, value] of entries(table, new Cursor(handle))) {
      if (id.equals(key)) accept(tag >> 8n, Number(tag & 255n), value);
      if (id.compare(key) > 0) return;
    }
    if (key.compare(last) < 0) return;
  }
}

function lookup(dir, names) {
  const watched = new Map();
  let budget = 64 * MiB;
  function read(name, limit) {
    const path = join(dir, name);
    const info = lstatSync(path);
    check(info.isFile() && info.nlink === 1 && info.size <= Math.min(limit, budget));
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      check(stat.ino === info.ino && stat.dev === info.dev && stat.size === info.size);
      watched.set(path, stat);
      budget -= stat.size;
      const bytes = readFileSync(fd);
      check(bytes.length === stat.size);
      return bytes;
    } finally { closeSync(fd); }
  }
  const current = read('CURRENT', 64).toString('utf8');
  check(/^MANIFEST-\d{6,16}\n$/.test(current));
  const { tables, log, previous } = manifest(read(current.trim(), 8 * MiB));
  const targets = names.map(name => {
    const key = Buffer.from('_loomtv://app\0\x01' + name);
    let latest = -1n, result;
    function accept(sequence, kind, value) {
      check(kind === 0 || kind === 1);
      if (sequence <= latest) return;
      latest = sequence;
      result = kind ? value : undefined;
    }
    for (const { id, size, first, last } of tables.values()) {
      if (key.compare(first) < 0 || key.compare(last) > 0) continue;
      const table = read(String(id).padStart(6, '0') + '.ldb', 16 * MiB);
      check(table.length === size);
      tableLookup(table, key, accept);
    }
    return { key, accept, get: () => result };
  });
  const directory = lstatSync(dir);
  for (const name of readdirSync(dir)) {
    if (!/^\d{6,16}\.log$/.test(name)) continue;
    const id = Number.parseInt(name, 10);
    if (id < log && id !== previous) continue;
    for (const batch of records(read(name, 16 * MiB))) {
      const start = batch.take(8).readBigUInt64LE(), count = batch.take(4).readUInt32LE();
      for (let n = 0; n < count; n++) {
        const kind = batch.take(1)[0];
        check(kind === 0 || kind === 1);
        const key = batch.field(), value = kind ? batch.field() : null;
        for (const target of targets) if (target.key.equals(key)) target.accept(start + BigInt(n), kind, value);
      }
      check(!batch.left);
    }
  }
  watched.set(dir, directory);
  for (const [path, before] of watched) {
    const after = lstatSync(path);
    check(after.dev === before.dev && after.ino === before.ino && after.size === before.size && after.mtimeMs === before.mtimeMs);
  }
  return targets.map(target => {
    const raw = target.get();
    if (!raw || raw.length > MiB || raw[0] > 1) return undefined;
    try { return JSON.parse(raw.subarray(1).toString(raw[0] ? 'latin1' : 'utf16le')); }
    catch { return undefined; }
  });
}

export function rendererLayout(database, owner) {
  if (basename(database) !== 'loomtv-canonical.sqlite' || !/^[\w.:-]{1,240}$/.test(owner)) return;
  const root = dirname(database), storage = join(root, 'Local Storage'), dir = join(storage, 'leveldb');
  try {
    for (const path of [root, storage, dir]) if (!lstatSync(path).isDirectory()) return;
    const [layout, hiddenSidebarItems] = lookup(dir, [
      'loom:layout:1:' + owner,
      'loomtv:sidebar-visibility:v1:' + JSON.stringify(['local', owner]),
    ]);
    return { layout, hiddenSidebarItems };
  } catch {
    // A missing, busy or unsupported renderer store must never prevent
    // a read of the canonical library or reset local preferences.
    return undefined;
  }
}
