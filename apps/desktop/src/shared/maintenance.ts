import { z } from 'zod';

const ids = z.array(z.string().min(1).max(1024)).min(1).max(500);
export const maintenanceRequest = z.discriminatedUnion('action', [
  z.object({
    action: z.enum(['pause', 'resume', 'cancel', 'preview', 'snapshot', 'snapshots']),
  }),
  z.object({ action: z.literal('snaplist'), offset: z.number().int().nonnegative() }),
  z.object({
    action: z.literal('export'),
    name: z.string().regex(/^loom-[0-9]{13}-[a-f0-9-]{36}\.snapshot\.json$/),
  }),
  z.object({ action: z.literal('compare'), ids: z.array(z.string().min(1).max(1024)).min(2).max(4) }),
  z.object({ action: z.literal('status'), revision: z.string().uuid().optional() }),
  z.object({ action: z.literal('undo'), editId: z.number().int().positive() }),
  z.object({ action: z.literal('edits'), offset: z.number().int().nonnegative() }),
  z.object({ action: z.literal('archive'), ids, revision: z.string().uuid() }),
  z.object({ action: z.literal('folder'), folder: z.string().min(1).max(4096), manual: z.boolean() }),
  z.object({
    action: z.literal('edit'),
    ids,
    title: z.string().trim().min(1).max(300).optional(),
    year: z.number().int().min(1800).max(2200).optional(),
    genre: z.string().trim().min(1).max(80).optional(),
    core: z.boolean().optional(),
    artwork: z.boolean().optional(),
  }),
]);
export type MaintenanceRequest = z.infer<typeof maintenanceRequest>;
export type MaintenanceReport = {
  paused: boolean;
  running: string[];
  manualFolders: string[];
  revision: string;
  candidates: { id: string; name: string; reason: string }[];
  message: string;
  editId?: number;
  snapshots?: { name: string; created: number; bytes: number }[];
  copies?: { id: string; hash: string; bytes: number; uniqueFile: boolean }[];
  changes?: { id: number; created: number; undone: number; summary: string; count: number }[];
  sameCandidates?: boolean;
  lastSnapshot: number;
  archiveCount: number;
  archivedBatch?: string;
};
