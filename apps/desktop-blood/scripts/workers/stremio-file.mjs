// An explicit file selection opens a private pipe, never an HTTP listener.
// The Electron client owns the single allowed loopback endpoint and paths.
import { createInterface } from 'node:readline';
import { electron, isMain } from './live-lib.mjs';

const hash = /^[a-f0-9]{40}$/;
const service = () => electron('main/stremioServiceClient');
const index = n => Number.isInteger(n) && n >= 0 && n <= 65535;

export async function prepareFile(input, client) {
  if (input.consent !== true || typeof input.id !== 'string' || !hash.test(input.id) ||
      !Number.isInteger(input.file) || input.file < 0 || input.file > 65536) {
    return { error: 'Review this source before using Stremio Service.' };
  }
  try {
    const api = client ?? await service();
    const status = await api.stremioServiceStatus();
    if (!status.available) return { error: 'Start Stremio Service on this Mac, then try again.' };
    // Ignore provider-supplied trackers, headers and URLs. The service client
    // supplies its own bounded discovery defaults after consent.
    const source = { infoHash: input.id, sources: [], ...(input.file ? { fileIdx: input.file - 1 } : {}) };
    const target = { type: input.kind, videoId: input.video };
    const { files, suggestedIndex, notice } = await api.prepareStremioTorrent(source, target, AbortSignal.timeout(45_000), status);
    return {
      info: notice,
      rows: files.map(file => ({
        name: file.name.split(/[\\/]/).at(-1).slice(0, 240), file: file.index + 1, size: file.size,
        info: `${file.index === suggestedIndex ? 'Suggested · ' : ''}${Math.ceil(file.size / 1048576)} MB`,
      })),
    };
  } catch {
    return { error: 'Stremio Service could not prepare this source. Try another source.' };
  }
}

export async function readPart(file, request, client) {
  const { id, number, size } = file;
  const { offset, length } = request;
  if (typeof id !== 'string' || !hash.test(id) || !index(number) || !Number.isSafeInteger(size) || size <= 0 ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(length) ||
      length <= 0 || length > 1048576 || offset + length > size) throw new Error('Invalid file range.');
  const api = client ?? await service();
  const url = api.stremioTorrentMediaUrl(id, number);
  const span = `${offset}-${offset + length - 1}`;
  const { response } = await api.openStremioTorrentMedia(url, { signal: AbortSignal.timeout(60_000), range: `bytes=${span}` });
  try {
    if (response.statusCode !== 206 || response.headers['content-range'] !== `bytes ${span}/${size}`) throw new Error('Wrong file range.');
    const data = Buffer.alloc(length);
    let received = 0;
    for await (const chunk of response) {
      if (received + chunk.length > length) throw new Error('Excess file data.');
      received += chunk.copy(data, received);
    }
    if (received !== length) throw new Error('Incomplete file data.');
    return data;
  } finally {
    response.destroy();
  }
}

if (isMain(import.meta)) {
  for (const name of ['log', 'info', 'debug', 'warn', 'error']) console[name] = () => {};
  try {
    const lines = createInterface({ input: process.stdin });
    let file;
    for await (const line of lines) {
      if (!file) file = JSON.parse(line);
      else process.stdout.write(await readPart(file, JSON.parse(line)));
    }
  } catch {
    process.exit(1);
  }
}
