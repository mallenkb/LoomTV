import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inventoryIdentity } from './importInventory.ts';

export type FileTransfer = {
  from: string;
  to: string;
  sourceIdentity: string;
  sourceStamp: string;
  staging: string;
  publishedIdentity?: string;
  digest?: string;
  phase: 'planned' | 'copied' | 'published' | 'moved';
};

export function fileStamp(file: string): string {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Only ordinary files can be moved by cleanup.');
  return `${inventoryIdentity(file)}:${stat.size}:${stat.mtimeMs}`;
}

export function digest(file: string): string {
  const hash = createHash('sha256');
  const descriptor = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let count: number;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0)
      hash.update(buffer.subarray(0, count));
    return hash.digest('hex');
  } finally {
    fs.closeSync(descriptor);
  }
}

export async function digestAsync(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) hash.update(chunk);
  return hash.digest('hex');
}

export function planFileTransfer(from: string, to: string): FileTransfer {
  return {
    from,
    to,
    sourceIdentity: inventoryIdentity(from) || '',
    sourceStamp: fileStamp(from),
    staging: path.join(path.dirname(to), `.loom-transfer-${randomUUID()}`),
    phase: 'planned',
  };
}

function syncPath(file: string, flags: 'r' | 'r+'): void {
  const descriptor = fs.openSync(file, flags);
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

async function syncPathAsync(file: string, flags: 'r' | 'r+'): Promise<void> {
  const handle = await fs.promises.open(file, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Sync recovery callers and interactive jobs must use the same journal states
// and checks. Only the potentially long I/O between these states differs.
type TransferStep =
  | { kind: 'hash'; file: string }
  | { kind: 'copy'; from: string; to: string }
  | { kind: 'sync'; file: string; flags: 'r' | 'r+' };

function runSync(step: TransferStep): string | void {
  switch (step.kind) {
    case 'hash':
      return digest(step.file);
    case 'copy':
      return fs.copyFileSync(step.from, step.to, fs.constants.COPYFILE_EXCL);
    case 'sync':
      return syncPath(step.file, step.flags);
  }
}

async function runAsync(step: TransferStep): Promise<string | void> {
  switch (step.kind) {
    case 'hash':
      return digestAsync(step.file);
    case 'copy':
      return fs.promises.copyFile(step.from, step.to, fs.constants.COPYFILE_EXCL);
    case 'sync':
      return syncPathAsync(step.file, step.flags);
  }
}

export function resumeFileTransfer(transfer: FileTransfer, persist: () => void): void {
  fs.mkdirSync(path.dirname(transfer.to), { recursive: true });
  const steps = transferSteps(transfer, persist);
  let step = steps.next();
  while (!step.done) step = steps.next(runSync(step.value));
}

export async function resumeFileTransferAsync(transfer: FileTransfer, persist: () => void): Promise<void> {
  await fs.promises.mkdir(path.dirname(transfer.to), { recursive: true });
  const steps = transferSteps(transfer, persist);
  let step = steps.next();
  while (!step.done) step = steps.next(await runAsync(step.value));
}

function* checksum(file: string): Generator<TransferStep, string, string | void> {
  const hash = yield { kind: 'hash', file };
  if (!hash) throw new Error('The file checksum could not be read.');
  return hash;
}

/** Each state is saved before the next destructive step. Link never overwrites. */
function* transferSteps(
  transfer: FileTransfer,
  persist: () => void,
): Generator<TransferStep, void, string | void> {
  const source = inventoryIdentity(transfer.from);
  const destination = inventoryIdentity(transfer.to);
  if ((transfer.phase === 'moved' || !source) && transfer.digest && destination === transfer.publishedIdentity) {
    if ((yield* checksum(transfer.to)) !== transfer.digest || inventoryIdentity(transfer.to) !== destination) {
      throw new Error('The moved file does not match its archive checksum.');
    }
  }
  if (transfer.phase === 'moved') {
    if (destination !== transfer.publishedIdentity)
      throw new Error('The moved file is missing or has been replaced.');
    if (inventoryIdentity(transfer.staging) === transfer.publishedIdentity) fs.unlinkSync(transfer.staging);
    return;
  }
  if (!source) {
    if (destination && destination === transfer.publishedIdentity) {
      transfer.phase = 'moved';
      persist();
      if (inventoryIdentity(transfer.staging) === transfer.publishedIdentity) fs.unlinkSync(transfer.staging);
      return;
    }
    throw new Error('The transfer source is missing. Its recovery record has been kept.');
  }
  if (source !== transfer.sourceIdentity || fileStamp(transfer.from) !== transfer.sourceStamp)
    throw new Error('The source changed after it was recorded.');
  if (destination && destination !== transfer.publishedIdentity) throw new Error('The destination is occupied.');
  const sameDrive = fs.statSync(transfer.from).dev === fs.statSync(path.dirname(transfer.to)).dev;
  if (transfer.phase === 'planned') {
    if (sameDrive) {
      transfer.digest ??= yield* checksum(transfer.from);
      transfer.publishedIdentity = transfer.sourceIdentity;
    } else {
      // An interrupted unverified copy is disposable, but only at our unique staging path.
      if (fs.existsSync(transfer.staging)) fs.unlinkSync(transfer.staging);
      yield { kind: 'copy', from: transfer.from, to: transfer.staging };
      yield { kind: 'sync', file: transfer.staging, flags: 'r+' };
      const sourceDigest = yield* checksum(transfer.from);
      if (
        fileStamp(transfer.from) !== transfer.sourceStamp ||
        (yield* checksum(transfer.staging)) !== sourceDigest
      ) {
        throw new Error('The cross-drive copy did not verify. The source was kept.');
      }
      if (transfer.digest && transfer.digest !== sourceDigest)
        throw new Error('Archived content changed. Both files were kept.');
      transfer.digest = sourceDigest;
      transfer.publishedIdentity = inventoryIdentity(transfer.staging) || '';
    }
    transfer.phase = 'copied';
    persist();
  }
  if (fileStamp(transfer.from) !== transfer.sourceStamp || !transfer.publishedIdentity) {
    throw new Error('The file changed before publication. The source was kept.');
  }
  if (!inventoryIdentity(transfer.to)) {
    fs.linkSync(sameDrive ? transfer.from : transfer.staging, transfer.to);
  }
  if (inventoryIdentity(transfer.to) !== transfer.publishedIdentity)
    throw new Error('The transfer destination changed.');
  if (process.platform !== 'win32') yield { kind: 'sync', file: path.dirname(transfer.to), flags: 'r' };
  transfer.phase = 'published';
  persist();
  if (
    transfer.digest &&
    ((!sameDrive && (yield* checksum(transfer.to)) !== transfer.digest) ||
      (yield* checksum(transfer.from)) !== transfer.digest)
  ) {
    throw new Error('Copy verification failed. Both copies were kept.');
  }
  // The caller may have yielded to the event loop during hashing or fsync.
  // Do not yield between the final identity checks and unlinking the source.
  if (
    inventoryIdentity(transfer.to) !== transfer.publishedIdentity ||
    fileStamp(transfer.from) !== transfer.sourceStamp
  ) {
    throw new Error('The source or destination changed during the move. Both copies were kept.');
  }
  fs.unlinkSync(transfer.from);
  if (process.platform !== 'win32') yield { kind: 'sync', file: path.dirname(transfer.from), flags: 'r' };
  transfer.phase = 'moved';
  persist();
  if (inventoryIdentity(transfer.staging) === transfer.publishedIdentity) fs.unlinkSync(transfer.staging);
}
