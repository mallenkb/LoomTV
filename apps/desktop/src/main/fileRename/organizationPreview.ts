import { createHash } from 'node:crypto';
import path from 'node:path';
import type { FileOrganizationHooks, OriginalImportPreview } from 'loom-media-server-headless/runtime';
import { within, type createImportInventory } from './importInventory.ts';
import { invertRenameOperations, type LoggedOperation, type RenameBatchRecord } from './renameExecutor.ts';
import type { RenamePlan } from './renamePlanner.ts';

type Options = {
  ownerProfileId: () => string;
  roots: () => string[];
  plan: () => RenamePlan;
  inventory: () => Pick<ReturnType<typeof createImportInventory>, 'all' | 'get' | 'preview'>;
  history: (limit: number, offset: number) => RenameBatchRecord[];
  batch: (id: string) => RenameBatchRecord | null;
  apply: (ids: string[]) => Promise<{ renamed: number }>;
  undo: (id: string) => { restored: number };
  restore: (id: string, approved: readonly LoggedOperation[]) => Promise<{ restored: number; complete: boolean; issues: { path: string; reason: string }[] }>;
};

function revision(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

function conflict(message: string) { return Object.assign(new Error(message), { status: 409, code: 'conflict' }); }

export function organizationPreview(options: Options): FileOrganizationHooks {
  function displayPath(file: string, roots: readonly string[]) {
    const root = roots.find((candidate) => within(file, candidate));
    return root ? path.relative(root, file) || path.basename(root) : path.basename(file);
  }

  function canPreview(profileId: string) {
    try { return options.ownerProfileId() === profileId; } catch { return false; }
  }

  function originalSnapshot(importId: string, scope: string): { view: OriginalImportPreview; operations: LoggedOperation[] } | null {
    const inventory = options.inventory();
    const record = inventory.get(importId);
    if (!record) return null;
    const preview = inventory.preview(importId);
    const heldEntries = record.entries.filter((entry) => entry.held && !entry.expired).length;
    const view: OriginalImportPreview = {
      id: importId,
      revision: revision([scope, record, preview]),
      canApply: !record.removedAt && !heldEntries && !preview.issues.length && preview.operations.length > 0
        && preview.operations.length <= 120 && options.roots().some((root) => path.resolve(root) === record.root),
      title: record.title,
      recordedFiles: record.entries.map((entry) => ({ original: displayPath(entry.original, [record.root]), current: displayPath(entry.current, [record.root]),
        role: entry.video ? 'video' : entry.kind === 'directory' ? 'folder' : 'sidecar' })),
      alreadyOriginal: preview.alreadyOriginal,
      heldEntries,
      totalEntries: preview.operations.length,
      entries: preview.operations.slice(0, 120).map((entry) => ({
        from: entry.from ? displayPath(entry.from, [record.root]) : '',
        to: displayPath(entry.to, [record.root]),
        role: entry.role,
      })),
      issues: preview.issues.slice(0, 120).map((issue) => ({
        file: displayPath(issue.path, [record.root]), reason: issue.reason,
      })),
    };
    return { view, operations: preview.operations };
  }

  function batch(id: string, scope: string): OriginalImportPreview | null {
    const record = options.batch(id);
    if (!record) return null;
    const roots = options.roots().sort((a, b) => b.length - a.length);
    return {
      id, revision: revision([scope, record]),
      canApply: !record.undoneAt && record.operations.length > 0 && record.operations.length <= 120,
      title: `Rename batch from ${new Date(record.createdAt).toLocaleString()}`,
      alreadyOriginal: 0,
      heldEntries: 0,
      totalEntries: record.operations.length,
      entries: invertRenameOperations(record.operations.slice(-120)).map((operation) => ({
        from: operation.from ? displayPath(operation.from, roots) : '',
        to: operation.to ? displayPath(operation.to, roots) : '',
        role: operation.role,
      })),
      issues: [],
    };
  }

  function operationError(error: unknown): never {
    if (error instanceof Error && (error.name === 'RenameError' || error.constructor === Error && !('code' in error))) {
      throw conflict(error.message);
    }
    throw error;
  }

  function history(kind: 'imports' | 'batches', offset: number) {
    const limit = 20;
    if (kind === 'batches') {
      const rows = options.history(limit + 1, offset);
      return { moreBatches: rows.length > limit, batches: rows.slice(0, limit).map((record) => ({
        id: record.id, title: `Rename batch from ${new Date(record.createdAt).toLocaleString()}`,
        undone: Boolean(record.undoneAt), operations: record.operations.length,
      })) };
    }
    const rows = options.inventory().all().reverse().slice(offset, offset + limit + 1);
    return { moreImports: rows.length > limit, imports: rows.slice(0, limit).map((record) => ({
      id: record.id, title: record.title, removed: Boolean(record.removedAt),
    })) };
  }

  return {
    canPreview,
    history,
    preview(scope) {
      const roots = options.roots().sort((a, b) => b.length - a.length);
      const plan = options.plan();
      const imports = history('imports', 0);
      const batches = history('batches', 0);
      return {
        totalEntries: plan.entries.length,
        totalSkipped: plan.skipped.length,
        entries: plan.entries.slice(0, 120).map((entry) => ({
          id: revision([scope, entry.id]).slice(0, 20),
          kind: entry.kind,
          title: entry.mediaTitle,
          label: entry.label,
          from: displayPath(entry.from, roots),
          to: displayPath(entry.to, roots),
          sidecarCount: entry.sidecars.length,
          sidecars: entry.sidecars.slice(0, 8).map((sidecar) => ({
            from: displayPath(sidecar.from, roots), to: displayPath(sidecar.to, roots),
          })),
          verification: entry.verification?.status,
          verificationNote: entry.verification?.note,
        })),
        skipped: plan.skipped.slice(0, 120).map((entry) => ({
          title: entry.mediaTitle, file: displayPath(entry.filePath, roots), reason: entry.reason,
        })),
        moreImports: imports.moreImports,
        moreBatches: batches.moreBatches,
        imports: imports.imports ?? [],
        batches: batches.batches ?? [],
      };
    },
    original: (id, scope) => originalSnapshot(id, scope)?.view ?? null,
    batch,
    async execute(profileId, command, scope) {
      if (!canPreview(profileId)) throw Object.assign(new Error('Select and unlock the Owner profile.'),{status:403,code:'permission_denied'});
      try {
        if (command.operation === 'apply') {
          const fullyShown = new Map(options.plan().entries.slice(0, 120).filter((entry) => entry.sidecars.length <= 8)
            .map((entry) => [revision([scope, entry.id]).slice(0, 20), entry.id]));
          const ids = command.ids.map((id) => {
            const entry = fullyShown.get(id);
            if (!entry) throw conflict('Refresh and review the proposed changes before applying them.');
            return entry;
          });
          const result = await options.apply(ids);
          return { message: `Renamed ${result.renamed} ${result.renamed === 1 ? 'video' : 'videos'}.` };
        }
        if (command.operation === 'undo') {
          const reviewed = batch(command.id, scope);
          if (!reviewed?.canApply || reviewed.revision !== command.revision) throw conflict('The reviewed file plan changed. Open a new preview before trying again.');
          const result = options.undo(command.id);
          return { message: `Undid the rename batch. ${result.restored} ${result.restored === 1 ? 'video restored' : 'videos restored'}.` };
        }
        const reviewed = originalSnapshot(command.id, scope);
        if (!reviewed?.view.canApply || reviewed.view.revision !== command.revision) throw conflict('The reviewed file plan changed. Open a new preview before trying again.');
        const result = await options.restore(command.id, reviewed.operations);
        return { message: result.complete ? `Restored ${result.restored} ${result.restored === 1 ? 'file' : 'files'}.`
          : `Restored ${result.restored} ${result.restored === 1 ? 'file' : 'files'}. ${result.issues[0]?.reason || 'Review the original import for remaining steps.'}` };
      } catch (error) { return operationError(error); }
    },
  };
}
