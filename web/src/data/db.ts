import { openDB } from "idb";
import type { DBSchema, IDBPDatabase, IDBPTransaction } from "idb";
import type { Op, Snapshot } from "../types.ts";
import { emptySnapshot, rebaseSnapshot } from "./logic.ts";

export interface BasketDBSchema extends DBSchema {
  meta: { key: string; value: { generation?: number; operationRevision?: number; pendingLogout?: boolean } };
  snapshot: { key: string; value: Snapshot };
  queue: { key: string; value: { op: Op; seq: number; firstAttempt?: number } };
}

export type BasketDB = IDBPDatabase<BasketDBSchema>;

export interface LocalState {
  snapshot: Snapshot | null;
  queue: Op[];
  generation: number;
  operationRevision: number;
  // Present only while a sign-out is unfinished. Nothing is stored or returned then.
  pendingLogout?: true;
}

export interface SnapshotChange {
  snapshot: Snapshot;
  acked?: string[];
  hasVolatileAck?: boolean;
  expectedOperationRevision?: number;
}

export type LocalChange =
  | { op: Op; precedingOps?: readonly Op[]; pendingSnapshot?: SnapshotChange; attempts?: WeakMap<Op, number> }
  | SnapshotChange;

const NAME = "basket";
const KEY = "state";
const STORES = ["meta", "snapshot", "queue"] as const;
export const RECEIPT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function openBasketDB(onClose?: () => void): Promise<BasketDB> {
  // Version 1 tabs replace the entire queue. Close those connections on upgrade.
  return openDB<BasketDBSchema>(NAME, 2, {
    upgrade(db, oldVersion) {
      if (oldVersion === 0) {
        db.createObjectStore("meta");
        db.createObjectStore("snapshot");
        db.createObjectStore("queue", { keyPath: "op.op_id" });
      }
    },
    blocking(_current, _next, event) {
      (event.target as IDBDatabase).close();
      onClose?.();
    },
    terminated: onClose,
  });
}

export function readLocal(db: BasketDB): Promise<LocalState> {
  return transactLocal(db);
}

export function writeLocal(db: BasketDB, change: LocalChange, expectedGeneration?: number): Promise<LocalState> {
  return transactLocal(db, change, expectedGeneration);
}

async function transactLocal(db: BasketDB, change?: LocalChange, expectedGeneration?: number): Promise<LocalState> {
  const tx = change ? db.transaction(STORES, "readwrite") : db.transaction(STORES, "readonly");
  try {
    const [local] = await Promise.all([updateTransaction(tx, change, expectedGeneration), tx.done]);
    return local;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // The transaction may already have aborted.
    }
    throw error;
  }
}

// Use the same acceptance rules for failed writes held in memory and for durable snapshots.
export function projectSnapshot(queue: Op[], revision: number, change: SnapshotChange) {
  if (change.expectedOperationRevision !== undefined && change.expectedOperationRevision !== revision) return null;
  const acked = new Set(change.acked);
  const acknowledged = queue.filter(op => acked.has(op.op_id));
  // A second sender may already have committed the batch in browsers without Web Locks.
  if (change.acked && acknowledged.length === 0 && !change.hasVolatileAck) return null;
  const remaining = queue.filter(op => !acked.has(op.op_id));
  return { acknowledged, queue: remaining, snapshot: rebaseSnapshot(change.snapshot, remaining) };
}

async function updateTransaction(
  tx: IDBPTransaction<BasketDBSchema, typeof STORES, "readonly"> | IDBPTransaction<BasketDBSchema, typeof STORES, "readwrite">,
  change?: LocalChange,
  expectedGeneration?: number,
): Promise<LocalState> {
  const [meta, cached, entries] = await Promise.all([
    tx.objectStore("meta").get(KEY),
    tx.objectStore("snapshot").get(KEY),
    tx.objectStore("queue").getAll(),
  ]);
  entries.sort((a, b) => a.seq - b.seq);
  const generation = meta?.generation ?? 0;
  let operationRevision = meta?.operationRevision ?? 0;
  let snapshot = cached ?? null;
  let queue = entries.map(entry => entry.op);

  // The cached snapshot already includes the queue. Append to that projection,
  // or replace it with a server snapshot projected through the remaining queue.
  if (meta?.pendingLogout) return { snapshot: null, queue: [], generation, operationRevision, pendingLogout: true };

  if (tx.mode === "readwrite" && change && (expectedGeneration === undefined || expectedGeneration === generation)) {
    const queueStore = tx.objectStore("queue");
    const snapshotStore = tx.objectStore("snapshot");
    const received = "op" in change ? change.pendingSnapshot : change;
    const projected = received && projectSnapshot(queue, operationRevision, received);
    if (projected) {
      queue = projected.queue;
      snapshot = projected.snapshot;
      // A delayed retry must yield to a newer download or acknowledgement from another tab.
      operationRevision += 1;
      await tx.objectStore("meta").put({ ...meta, generation, operationRevision }, KEY);
      await Promise.all(projected.acknowledged.map(op => queueStore.delete(op.op_id)));
    }
    let saveSnapshot = !!projected;
    if ("op" in change) {
      const queuedIds = new Set(queue.map(op => op.op_id));
      const additions: Op[] = [];
      let seq = entries.at(-1)?.seq ?? 0;
      for (const op of [...(change.precedingOps ?? []), change.op]) {
        if (queuedIds.has(op.op_id)) continue;
        await queueStore.add({ op, seq: ++seq, firstAttempt: change.attempts?.get(op) });
        queuedIds.add(op.op_id);
        additions.push(op);
        queue.push(op);
      }
      if (additions.length > 0) {
        snapshot = rebaseSnapshot(snapshot ?? emptySnapshot(), additions);
        saveSnapshot = true;
      }
    }
    if (saveSnapshot && snapshot) await snapshotStore.put(snapshot, KEY);
  }
  return { snapshot, queue, generation, operationRevision };
}

/**
 * Record the first attempt before posting. Return null for a stale batch.
 * If any receipts expired, reconcile them before starting other edits.
 */
export async function prepareBatch(db: BasketDB, ids: string[], generation: number, now: number): Promise<string[] | null> {
  const tx = db.transaction(["meta", "queue"], "readwrite");
  async function record() {
    const queue = tx.objectStore("queue");
    const [meta, entries] = await Promise.all([
      tx.objectStore("meta").get(KEY),
      Promise.all(ids.map(id => queue.get(id))),
    ]);
    if (meta?.pendingLogout || (meta?.generation ?? 0) !== generation) return null;
    const expired: string[] = [];
    for (const entry of entries) {
      if (!entry) return null;
      if (entry.firstAttempt !== undefined && now - entry.firstAttempt > RECEIPT_WINDOW_MS) expired.push(entry.op.op_id);
    }
    if (expired.length === 0) {
      await Promise.all(entries.map(entry =>
        entry && entry.firstAttempt === undefined ? queue.put({ ...entry, firstAttempt: now }) : undefined));
    }
    return expired;
  }
  const [expired] = await Promise.all([record(), tx.done]);
  return expired;
}

/**
 * Purges local data. Returns the new generation, which identifies this sign-out,
 * or undefined when `expectedGeneration` no longer matches: a newer session owns
 * the data and is left alone.
 */
export async function clearLocal(
  db: BasketDB,
  options: { pendingLogout?: boolean; expectedGeneration?: number } = {},
): Promise<number | undefined> {
  const tx = db.transaction(STORES, "readwrite");
  const meta = tx.objectStore("meta");
  const previous = await meta.get(KEY);
  if (options.expectedGeneration !== undefined && (previous?.generation ?? 0) !== options.expectedGeneration) {
    await tx.done;
    return undefined;
  }
  const generation = (previous?.generation ?? 0) + 1;
  await Promise.all([
    // Reject writes from tabs that still hold state from before sign-out.
    // The marker is written with the purge, so a reload cannot see one without the other.
    meta.put({ generation, ...(options.pendingLogout ? { pendingLogout: true } : {}) }, KEY),
    tx.objectStore("snapshot").clear(),
    tx.objectStore("queue").clear(),
  ]);
  await tx.done;
  return generation;
}

/** The generation of the unfinished sign-out, if any. */
export async function readPendingLogout(db: BasketDB): Promise<number | undefined> {
  const meta = await db.get("meta", KEY);
  return meta?.pendingLogout ? (meta.generation ?? 0) : undefined;
}

/**
 * Removes the marker of one sign-out, never a newer one. Returns true while a
 * marker is still stored, which means another sign-out is pending.
 */
export async function finishPendingLogout(db: BasketDB, generation: number): Promise<boolean> {
  const tx = db.transaction("meta", "readwrite");
  const meta = await tx.store.get(KEY);
  let remaining = !!meta?.pendingLogout;
  if (meta?.pendingLogout && (meta.generation ?? 0) === generation) {
    const { pendingLogout: _, ...rest } = meta;
    await tx.store.put(rest, KEY);
    remaining = false;
  }
  await tx.done;
  return remaining;
}
