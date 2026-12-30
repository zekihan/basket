import { ApiError, downloadExport, getSnapshot, getSimilar, postLogout, postOps } from "./api.ts";
import { clearLocal, finishPendingLogout, openBasketDB, prepareBatch, projectSnapshot, readLocal, readPendingLogout, RECEIPT_WINDOW_MS, writeLocal } from "./db.ts";
import { emptySnapshot, filterAckedOps, rebaseSnapshot, ulid } from "./logic.ts";
import type { BasketDB, LocalChange, LocalState, SnapshotChange } from "./db.ts";
import type { Item, Op, Snapshot } from "../types.ts";

export interface Toast {
  id: string;
  message: string;
}

export interface StoreState {
  snapshot: Snapshot | null;
  queue: Op[];
  online: boolean;
  signedOut: boolean;
  logoutPending: boolean;
  syncBlocked: boolean;
  hasVolatileEdits: boolean;
  sending: boolean;
  toasts: Toast[];
  undoTarget: string | null;
  retryIn: number | null;
}

const BATCH = 200;

export class Store {
  private dbPromise: Promise<BasketDB> | null = null;
  private state: StoreState;
  private listeners = new Set<() => void>();
  private sending = false;
  private sendRequested: boolean | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;
  private logoutTimer: ReturnType<typeof setTimeout> | null = null;
  private logoutBackoffMs = 1000;
  private loggingOut: Promise<void> | null = null;
  private confirmedGeneration: number | undefined;
  private purgePending = false;
  private purgeGeneration: number | undefined;
  private logoutTimeoutMs: number;
  private lastToastId = 0;
  private generation: number | undefined;
  private volatileQueue: Op[] = [];
  private volatileAttempts = new WeakMap<Op, number>();
  private pendingSnapshot: SnapshotChange | undefined;
  private storageTimer: ReturnType<typeof setTimeout> | null = null;
  private storageBackoffMs = 1000;
  private localUpdate = Promise.resolve<LocalState | undefined>(undefined);

  constructor(options: { logoutTimeoutMs?: number } = {}) {
    this.logoutTimeoutMs = options.logoutTimeoutMs ?? 10000;
    this.state = {
      snapshot: null,
      queue: [],
      online: typeof navigator === "undefined" ? true : navigator.onLine,
      signedOut: false,
      logoutPending: false,
      syncBlocked: false,
      hasVolatileEdits: false,
      sending: false,
      toasts: [],
      undoTarget: null,
      retryIn: null,
    };
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => this.handleOnline());
      window.addEventListener("offline", () => this.handleOffline());
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") return;
        if (this.state.logoutPending) {
          void this.finishLogout();
          return;
        }
        // Check shared state even offline. When online, also pick up changes from other clients.
        void this.updateLocal().then(() => this.sendQueue(true));
      });
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): StoreState => this.state;

  private setState(patch: Partial<StoreState>): void {
    this.state = { ...this.state, ...patch, hasVolatileEdits: this.volatileQueue.length > 0 };
    for (const listener of this.listeners) listener();
  }

  private db(): Promise<BasketDB> {
    if (!this.dbPromise) {
      // A closed or failed connection must not stay cached: a later attempt reopens it.
      const forget = () => {
        if (this.dbPromise === promise) this.dbPromise = null;
      };
      const promise: Promise<BasketDB> = openBasketDB(forget).catch(error => {
        forget();
        throw error;
      });
      this.dbPromise = promise;
    }
    return this.dbPromise;
  }

  /** Drops the cached connection after a transaction failed, so the next attempt opens a fresh one. */
  private resetDb(): void {
    const old = this.dbPromise;
    this.dbPromise = null;
    void old?.then(db => db.close(), () => undefined);
  }

  private updateLocal(change?: LocalChange): Promise<LocalState | undefined> {
    const update = () => this.applyLocal(change).finally(() => this.scheduleStorageRetry());
    this.localUpdate = this.localUpdate.then(update, update);
    return this.localUpdate;
  }

  private scheduleStorageRetry(): void {
    if (this.state.signedOut || this.state.syncBlocked || (!this.pendingSnapshot && this.volatileQueue.length === 0)) {
      if (this.storageTimer) clearTimeout(this.storageTimer);
      this.storageTimer = null;
      this.storageBackoffMs = 1000;
      return;
    }
    if (this.storageTimer) return;
    this.storageTimer = setTimeout(() => {
      this.storageTimer = null;
      void this.updateLocal();
    }, this.storageBackoffMs);
    this.storageBackoffMs = Math.min(this.storageBackoffMs * 2, 30000);
  }

  private rememberEdit(op: Op): void {
    if (!this.volatileQueue.some(entry => entry.op_id === op.op_id)) this.volatileQueue.push(op);
  }

  private blockSync(change?: LocalChange): void {
    if (this.state.signedOut) return;
    // Keep intent private until a transaction verifies the session that made the edit.
    if (this.generation !== undefined && change && "op" in change) this.rememberEdit(change.op);
    this.setState({ syncBlocked: true });
  }

  private async applyLocal(change?: LocalChange): Promise<LocalState | undefined> {
    if (this.state.signedOut) return;
    const last = this.volatileQueue.at(-1);
    if (change && "op" in change) {
      // Retry older memory-only edits in the same transaction as the new edit.
      change = { ...change, precedingOps: this.volatileQueue };
    } else if (!change && last) {
      change = { op: last, precedingOps: this.volatileQueue.slice(0, -1) };
    } else if (change?.acked) {
      const acked = change.acked;
      const hasVolatileAck = this.volatileQueue.some(op => acked.includes(op.op_id));
      this.volatileQueue = filterAckedOps(this.volatileQueue, acked);
      change = { ...change, hasVolatileAck };
    }
    if (change && "op" in change) {
      change.pendingSnapshot = this.pendingSnapshot;
      change.attempts = this.volatileAttempts;
    } else if (!change) {
      change = this.pendingSnapshot;
    } else if (this.pendingSnapshot?.acked) {
      // A newer server result also covers earlier acknowledgements still missing on disk.
      change = {
        ...change,
        acked: [...this.pendingSnapshot.acked, ...(change.acked ?? [])],
        hasVolatileAck: change.hasVolatileAck || this.pendingSnapshot.hasVolatileAck,
      };
    }
    const generation = this.generation;
    let local: LocalState;
    let db: BasketDB;
    try {
      db = await this.db();
    } catch {
      this.blockSync(change);
      return;
    }
    try {
      local = await (change ? writeLocal(db, change, generation) : readLocal(db));
      this.pendingSnapshot = undefined;
    } catch {
      this.resetDb();
      if (!change) {
        this.blockSync();
        return;
      }
      // Before keeping the change in memory only, make sure no sign-out happened meanwhile.
      try {
        local = await readLocal(await this.db());
        if (!this.state.signedOut && !local.pendingLogout && generation === local.generation) {
          if ("op" in change) this.rememberEdit(change.op);
          else this.pendingSnapshot = change;
        }
      } catch {
        this.blockSync(change);
        return;
      }
    }
    if (this.state.signedOut) return;
    if (local.pendingLogout) {
      this.enterPendingLogout();
      return;
    }
    if (generation !== undefined && generation !== local.generation) {
      this.volatileQueue = [];
      this.pendingSnapshot = undefined;
      this.setState({ snapshot: null, queue: [], signedOut: true, toasts: [], retryIn: null });
      return;
    }
    this.generation = local.generation;
    if (this.pendingSnapshot) {
      const projected = projectSnapshot(local.queue, local.operationRevision, this.pendingSnapshot);
      if (projected) {
        this.pendingSnapshot.expectedOperationRevision = local.operationRevision;
        local = { ...local, snapshot: projected.snapshot, queue: projected.queue };
      } else {
        this.pendingSnapshot = undefined;
      }
    }
    const base = local.snapshot;
    const queuedIds = new Set(local.queue.map(op => op.op_id));
    this.volatileQueue = this.volatileQueue.filter(op => !queuedIds.has(op.op_id));
    const snapshot = this.volatileQueue.length > 0
      ? rebaseSnapshot(base ?? emptySnapshot(), this.volatileQueue)
      : base;
    this.setState({ snapshot, queue: [...local.queue, ...this.volatileQueue], syncBlocked: false });
    return local;
  }

  async startup(): Promise<void> {
    // The first local read also checks for an unfinished sign-out, which wins over
    // everything else: no snapshot is shown or fetched while it is pending.
    await this.updateLocal();
    if (this.state.signedOut || this.state.syncBlocked || !this.state.online) return;
    if (this.state.queue.length > 0) {
      void this.sendQueue();
      return;
    }
    await this.sendQueue(true);
  }

  private handleOnline(): void {
    this.setState({ online: true });
    if (this.state.logoutPending) {
      this.logoutBackoffMs = 1000;
      void this.finishLogout();
      return;
    }
    this.backoffMs = 1000;
    // Every send reads the persisted sign-out marker before it fetches anything.
    void this.sendQueue(true);
  }

  private handleOffline(): void {
    this.setState({ online: false });
  }

  pushToast(message: string, persistent = false): void {
    this.lastToastId += 1;
    const id = `t${this.lastToastId}`;
    this.setState({ toasts: [...this.state.toasts, { id, message }] });
    if (persistent) return;
    setTimeout(() => {
      this.setState({ toasts: this.state.toasts.filter(t => t.id !== id) });
    }, 4000);
  }

  dismissToast(id: string): void {
    this.setState({ toasts: this.state.toasts.filter(t => t.id !== id) });
  }

  async enqueue(op: Op): Promise<void> {
    if (this.state.signedOut) return;
    const withId: Op = { ...op, op_id: op.op_id ?? ulid() } as Op;
    await this.updateLocal({ op: withId });
    if (this.state.signedOut) return;
    this.setState({ undoTarget: this.state.syncBlocked || withId.type === "set_time_zone" ? null : withId.op_id });
    void this.sendQueue();
  }

  private prepareVolatileBatch(batch: Op[]): string[] {
    const now = Date.now();
    const expired: string[] = [];
    for (const op of batch) {
      const first = this.volatileAttempts.get(op);
      if (first !== undefined && now - first > RECEIPT_WINDOW_MS) expired.push(op.op_id);
    }
    if (expired.length === 0) {
      for (const op of batch) {
        if (!this.volatileAttempts.has(op)) this.volatileAttempts.set(op, now);
      }
    }
    return expired;
  }

  private async syncQueue(refresh: boolean): Promise<void> {
    if (this.state.signedOut || !this.state.online) return;
    const local = await this.updateLocal();
    if (this.state.signedOut || this.state.syncBlocked || !this.state.online) return;
    // An empty send must not cancel a failed refresh without obtaining a snapshot.
    if (this.state.queue.length === 0 && (refresh || this.state.retryIn !== null)) {
      const snapshot = await getSnapshot();
      if (this.state.signedOut) return;
      await this.updateLocal({ snapshot, expectedOperationRevision: local?.operationRevision });
    }
    while (!this.state.signedOut && !this.state.syncBlocked && this.state.online && this.state.queue.length > 0) {
      if (this.generation === undefined) return;
      // Memory-only edits follow the durable queue. Prepare them separately so a
      // failed IndexedDB transaction cannot start their receipt window.
      const durable = this.state.queue.length - this.volatileQueue.length;
      const batch = this.state.queue.slice(0, durable ? Math.min(durable, BATCH) : BATCH);
      const expired = durable
        ? await prepareBatch(await this.db(), batch.map(op => op.op_id), this.generation, Date.now())
        : this.prepareVolatileBatch(batch);
      if (this.state.signedOut || this.state.syncBlocked || !this.state.online) return;
      if (!expired) {
        await this.updateLocal();
        continue;
      }
      if (expired.length > 0) {
        const snapshot = await getSnapshot();
        await this.updateLocal({ snapshot, acked: expired });
        if (this.state.signedOut || this.state.syncBlocked) return;
        if (this.state.undoTarget && expired.includes(this.state.undoTarget)) this.setState({ undoTarget: null });
        this.pushToast("Some edits were first sent over 30 days ago. Check your lists and re-enter any missing changes.", true);
        continue;
      }
      const response = await postOps(batch);
      if (this.state.signedOut) return;
      const acked = response.results.map(result => result.op_id);
      if (filterAckedOps(batch, acked).length === batch.length) throw new Error("No operations acknowledged");
      await this.updateLocal({ snapshot: response.snapshot, acked });
      if (this.state.signedOut) return;
      for (const result of response.results) {
        if (!result.ok && result.op_id === this.state.undoTarget) this.setState({ undoTarget: null });
        if (!result.ok && result.error) this.pushToast(result.error.message);
      }
    }
  }

  async sendQueue(refresh = false): Promise<void> {
    if (this.sending) {
      this.sendRequested = refresh || this.sendRequested === true;
      return;
    }
    if (this.state.signedOut || this.state.syncBlocked || !this.state.online) return;
    this.sending = true;
    this.setState({ sending: true });
    try {
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      // Read the shared queue after acquiring the lock, so tabs send in order
      // and a slower server response cannot overwrite a newer snapshot.
      if (locks) {
        await locks.request("basket-sync", () => this.syncQueue(refresh));
      } else {
        await this.syncQueue(refresh);
      }
      this.backoffMs = 1000;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.setState({ retryIn: null });
    } catch (error) {
      if (this.state.signedOut) return;
      if (error instanceof ApiError && error.status === 401) {
        this.setState({ signedOut: true, retryIn: null });
        return;
      }
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 30000);
      this.setState({ retryIn: delay });
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        void this.sendQueue(refresh);
      }, delay);
    } finally {
      this.sending = false;
      this.setState({ sending: false });
      if (this.sendRequested !== null) {
        const requestedRefresh = this.sendRequested;
        this.sendRequested = null;
        void this.sendQueue(requestedRefresh);
      }
    }
  }

  async signOut(): Promise<void> {
    this.enterPendingLogout(false);
    // The purge is retried with the logout until it is confirmed.
    this.purgePending = true;
    this.purgeGeneration = this.generation;
    await this.finishLogout();
  }

  private enterPendingLogout(retry = true): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.volatileQueue = [];
    this.pendingSnapshot = undefined;
    this.scheduleStorageRetry();
    this.setState({ signedOut: true, logoutPending: true, syncBlocked: false, snapshot: null, queue: [], toasts: [], retryIn: null });
    if (retry && this.state.online) void this.finishLogout();
  }

  /** Retries an unfinished sign-out. Resolves once the server has ended the session. */
  finishLogout(): Promise<void> {
    if (!this.state.logoutPending) return Promise.resolve();
    this.loggingOut ??= this.attemptLogout().finally(() => {
      this.loggingOut = null;
    });
    return this.loggingOut;
  }

  /** Checks the sign-out marker again after it could not be read. */
  async recheck(): Promise<void> {
    // syncBlocked stays set until a read succeeds, so nothing private shows meanwhile.
    await this.startup();
  }

  private async attemptLogout(): Promise<void> {
    if (this.logoutTimer) clearTimeout(this.logoutTimer);
    this.logoutTimer = null;
    try {
      if (this.purgePending) {
        // Purge and mark the sign-out unfinished in one transaction, so a reload
        // never sees the session as ended while the server cookie is still valid.
        // Skipped when a newer session has taken over the data since this sign-out began.
        await clearLocal(await this.db(), { pendingLogout: true, expectedGeneration: this.purgeGeneration });
        this.purgePending = false;
      }
      // One attempt at a time across tabs, so a stale retry cannot end a newer session.
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      if (locks) await locks.request("basket-logout", () => this.runLogout());
      else await this.runLogout();
    } catch {
      this.resetDb();
      const delay = this.logoutBackoffMs;
      this.logoutBackoffMs = Math.min(this.logoutBackoffMs * 2, 30000);
      this.logoutTimer = setTimeout(() => {
        this.logoutTimer = null;
        void this.finishLogout();
      }, delay);
      return;
    }
    this.logoutBackoffMs = 1000;
    this.setState({ logoutPending: false });
  }

  private async runLogout(): Promise<void> {
    const db = await this.db();
    // Another tab may have finished this sign-out already; the marker is the only truth.
    const generation = await readPendingLogout(db);
    if (generation === undefined) return;
    if (this.confirmedGeneration !== generation) {
      await postLogout(this.logoutTimeoutMs);
      this.confirmedGeneration = generation;
    }
    // Sign-in stays unavailable until the marker is confirmed gone, so a later
    // startup cannot log a fresh session out. A failure here retries only this step,
    // and a newer sign-out's marker is never removed.
    if (await finishPendingLogout(db, generation)) throw new Error("another sign-out is pending");
  }

  async exportJSON(): Promise<void> {
    await downloadExport();
  }

  async fetchSimilar(title: string): Promise<Item[]> {
    if (!this.state.online) return [];
    try {
      return await getSimilar(title);
    } catch {
      return [];
    }
  }
}

export type Gate = "logout-pending" | "sign-in" | "check-failed" | null;

/** What replaces the lists, if anything. Private lists never show while the sign-out state is unknown. */
export function gateFor(state: StoreState): Gate {
  if (state.signedOut) return state.logoutPending ? "logout-pending" : "sign-in";
  return state.syncBlocked ? "check-failed" : null;
}

let shared: Store | null = null;

export function getStore(): Store {
  shared ??= new Store();
  return shared;
}
