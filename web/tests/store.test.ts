import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import "fake-indexeddb/auto";
import { clearLocal, openBasketDB, readLocal, writeLocal } from "../src/data/db.ts";
import { applyOp, emptySnapshot } from "../src/data/logic.ts";
import { Store } from "../src/data/store.ts";
import type { Op } from "../src/types.ts";

beforeEach(async () => {
  const db = await openBasketDB();
  await clearLocal(db);
  db.close();
});

function offlineTab() {
  const events = new EventTarget();
  const connectivity = { onLine: false };
  Object.defineProperty(globalThis, "navigator", { value: connectivity, configurable: true });
  Object.assign(globalThis, { window: events, document: new EventTarget() });
  const store = new Store();
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");
  return {
    store,
    events,
    reconnect() {
      connectivity.onLine = true;
      events.dispatchEvent(new Event("online"));
      return store.getState().sending ? synced(store) : Promise.resolve();
    },
  };
}

const first: Op = { op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW", type: "add_item", id: "coffee", fields: { title: "coffee" } };
const second: Op = { op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", type: "add_item", id: "filters", fields: { title: "filters" } };
const serverSnapshot = applyOp({ ...emptySnapshot(), today: "2026-11-26" }, {
  ...first,
  id: "tea",
  fields: { title: "tea" },
});

function items(store: Store) {
  return store.getState().snapshot?.items.map(item => item.id).sort();
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function synced(store: Store): Promise<void> {
  return new Promise(resolve => {
    const unsubscribe = store.subscribe(() => {
      if (store.getState().sending) return;
      unsubscribe();
      resolve();
    });
  });
}

function abortTransactions(t: TestContext, fail: (mode?: IDBTransactionMode) => boolean) {
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, "transaction", function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
    const tx = transaction.apply(this, args);
    if (fail(args[1])) queueMicrotask(() => tx.abort());
    return tx;
  });
}

test("retries memory-only edits while offline and clears the warning after persistence", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store } = offlineTab();
  await store.startup();
  let failing = true;
  abortTransactions(t, mode => failing && mode === "readwrite");
  await store.enqueue(first);
  await store.enqueue(second);
  assert.equal(store.getState().hasVolatileEdits, true);
  assert.deepEqual(items(store), ["coffee", "filters"]);

  const db = await openBasketDB();
  assert.deepEqual((await readLocal(db)).queue, []);
  failing = false;
  const saved = signal();
  const unsubscribe = store.subscribe(() => {
    if (!store.getState().hasVolatileEdits) saved.resolve();
  });
  t.mock.timers.tick(1000);
  await saved.promise;
  unsubscribe();
  assert.deepEqual((await readLocal(db)).queue, [first, second]);
  db.close();
  const reload = offlineTab();
  await reload.store.startup();
  assert.deepEqual(items(reload.store), ["coffee", "filters"]);
});

test("retries an offline purchase against a snapshot that could only be loaded in memory", async t => {
  const tab = offlineTab();
  await tab.store.startup();
  let failing = true;
  abortTransactions(t, mode => failing && mode === "readwrite");
  t.mock.method(globalThis, "fetch", async () => Response.json(serverSnapshot));
  await tab.reconnect();
  tab.events.dispatchEvent(new Event("offline"));
  assert.deepEqual(tab.store.getState().snapshot, serverSnapshot);

  const buy: Op = { type: "mark_bought", op_id: first.op_id, id: "tea", purchase_id: "sale" };
  await tab.store.enqueue(buy);
  assert.equal(tab.store.getState().snapshot?.purchases.length, 1);
  failing = false;
  await tab.store.recheck();
  const reload = offlineTab();
  await reload.store.startup();
  assert.deepEqual(reload.store.getState().queue, [buy]);
  assert.equal(reload.store.getState().snapshot?.items[0].status, "bought");
  assert.equal(reload.store.getState().snapshot?.purchases.length, 1);
});

test("a recovered storage write keeps the latest downloaded list over an older cache", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const db = await openBasketDB();
  await writeLocal(db, { snapshot: applyOp(emptySnapshot(), first) });
  db.close();
  const tab = offlineTab();
  await tab.store.startup();
  let failing = true;
  abortTransactions(t, mode => failing && mode === "readwrite");
  t.mock.method(globalThis, "fetch", async () => Response.json(serverSnapshot));
  await tab.reconnect();
  tab.events.dispatchEvent(new Event("offline"));
  assert.deepEqual(items(tab.store), ["tea"]);
  const buy: Op = { type: "mark_bought", op_id: second.op_id, id: "tea", purchase_id: "sale" };
  await tab.store.enqueue(buy);
  assert.deepEqual(items(tab.store), ["tea"]);
  assert.equal(tab.store.getState().snapshot?.purchases.length, 1);
  failing = false;
  await tab.store.recheck();
  const reload = offlineTab();
  await reload.store.startup();
  assert.deepEqual(reload.store.getState().queue, [buy]);
  assert.deepEqual(items(reload.store), ["tea"]);
  assert.equal(reload.store.getState().snapshot?.purchases.length, 1);
});

test("a failed download write yields to a newer snapshot saved by another tab", async t => {
  const tab = offlineTab();
  await tab.store.startup();
  let failing = true;
  abortTransactions(t, mode => failing && mode === "readwrite");
  t.mock.method(globalThis, "fetch", async () => Response.json(serverSnapshot));
  await tab.reconnect();
  tab.events.dispatchEvent(new Event("offline"));
  assert.deepEqual(items(tab.store), ["tea"]);
  failing = false;
  const db = await openBasketDB();
  await writeLocal(db, { snapshot: applyOp(emptySnapshot(), first) });
  db.close();
  await tab.store.enqueue(second);
  assert.deepEqual(items(tab.store), ["coffee", "filters"]);
});

test("retries a failed acknowledgement write without reapplying a purchase", async t => {
  const db = await openBasketDB();
  await writeLocal(db, { snapshot: serverSnapshot });
  db.close();
  const tab = offlineTab();
  await tab.store.startup();
  const buy: Op = { type: "mark_bought", op_id: second.op_id, id: "tea", purchase_id: "sale" };
  await tab.store.enqueue(buy);
  let failing = false;
  abortTransactions(t, mode => failing && mode === "readwrite");
  t.mock.method(globalThis, "fetch", async () => {
    failing = true;
    return Response.json({ snapshot: applyOp(serverSnapshot, buy), results: [{ op_id: buy.op_id, ok: true }] });
  });
  await tab.reconnect();
  tab.events.dispatchEvent(new Event("offline"));
  assert.deepEqual(tab.store.getState().queue, []);
  assert.equal(tab.store.getState().snapshot?.purchases.length, 1);
  failing = false;
  await tab.store.enqueue(first);
  const reload = offlineTab();
  await reload.store.startup();
  assert.deepEqual(reload.store.getState().queue, [first]);
  assert.equal(reload.store.getState().snapshot?.purchases.length, 1);
});

for (const signedOut of [false, true]) {
  test(`an edit blocked by a failed storage check stays with its original session (signed out: ${signedOut})`, async t => {
    const { store } = offlineTab();
    await store.startup();
    let failing = true;
    abortTransactions(t, () => failing);
    await store.enqueue(first);
    assert.equal(store.getState().syncBlocked, true);
    assert.equal(store.getState().undoTarget, null);
    assert.deepEqual(store.getState().queue, []);

    failing = false;
    const db = await openBasketDB();
    if (signedOut) await clearLocal(db);
    await store.recheck();
    assert.deepEqual((await readLocal(db)).queue, signedOut ? [] : [first]);
    assert.equal(store.getState().signedOut, signedOut);
    assert.equal(store.getState().hasVolatileEdits, false);
    db.close();
  });
}

for (const cached of [null, applyOp(emptySnapshot(), first)]) {
  test(`refreshes a ${cached ? "stale" : "missing"} snapshot on reconnect with no queued edits`, { timeout: 5000 }, async t => {
    if (cached) {
      const db = await openBasketDB();
      await writeLocal(db, { snapshot: cached });
      db.close();
    }
    const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(serverSnapshot));
    const tab = offlineTab();
    await tab.store.startup();
    assert.deepEqual(tab.store.getState().snapshot, cached);
    assert.equal(fetch.mock.callCount(), 0);

    await tab.reconnect();
    assert.equal(fetch.mock.callCount(), 1);
    const [url, options] = fetch.mock.calls[0].arguments;
    assert.equal(url, "/api/snapshot");
    assert.equal(options?.method ?? "GET", "GET");
    assert.deepEqual(tab.store.getState().snapshot, serverSnapshot);
  });
}

test("reapplies edits queued during a reconnect refresh before sending them in order", { timeout: 5000 }, async t => {
  const tab = offlineTab();
  await tab.store.startup();
  const refreshStarted = signal();
  const releaseRefresh = signal();
  const sendStarted = signal();
  const releaseSend = signal();
  const sent: Op[] = [];
  const committed = applyOp(applyOp(serverSnapshot, first), second);
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url === "/api/snapshot") {
      refreshStarted.resolve();
      await releaseRefresh.promise;
      return Response.json(serverSnapshot);
    }
    assert.equal(url, "/api/ops");
    const { ops } = JSON.parse(options.body as string) as { ops: Op[] };
    sent.push(...ops);
    sendStarted.resolve();
    await releaseSend.promise;
    return Response.json({ snapshot: committed, results: ops.map(op => ({ op_id: op.op_id, ok: true })) });
  });

  const refreshed = tab.reconnect();
  await refreshStarted.promise;
  await tab.store.enqueue(first);
  await tab.store.enqueue(second);
  assert.deepEqual(items(tab.store), ["coffee", "filters"]);
  releaseRefresh.resolve();
  await sendStarted.promise;
  assert.deepEqual(tab.store.getState().queue, [first, second]);
  assert.deepEqual(items(tab.store), ["coffee", "filters", "tea"]);
  assert.deepEqual(sent, [first, second]);
  releaseSend.resolve();
  await refreshed;
  assert.deepEqual(tab.store.getState().queue, []);
  assert.deepEqual(tab.store.getState().snapshot, committed);
});

for (const trigger of ["resume", "resume after failure", "empty send after failure"]) {
  test(`refreshes cached lists on ${trigger}`, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const cached = applyOp(emptySnapshot(), first);
    const db = await openBasketDB();
    await writeLocal(db, { snapshot: cached });
    db.close();

    const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
    Object.assign(globalThis, { window: new EventTarget(), document: doc });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "window");
      Reflect.deleteProperty(globalThis, "document");
    });
    let calls = 0;
    const failFirst = trigger !== "resume";
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, "/api/snapshot");
      calls++;
      if (calls === 1 && failFirst) throw new TypeError("temporary outage");
      return Response.json(calls === 1 ? cached : serverSnapshot);
    });

    const store = new Store();
    await store.startup();
    assert.equal(store.getState().retryIn, failFirst ? 1000 : null);
    assert.deepEqual(store.getState().snapshot, cached);
    if (trigger.startsWith("resume")) {
      const started = signal();
      const unsubscribe = store.subscribe(() => {
        if (store.getState().sending) started.resolve();
      });
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
      await started.promise;
      unsubscribe();
      if (store.getState().sending) await synced(store);
    } else {
      await store.sendQueue();
    }
    t.mock.timers.tick(60000);
    if (store.getState().sending) await synced(store);
    assert.equal(calls, 2);
    assert.equal(store.getState().retryIn, null);
    assert.deepEqual(store.getState().snapshot, serverSnapshot);
  });
}

for (const expired of [false, true]) {
  test(`an unconfirmed operation is retried only through day 30 (expired: ${expired})`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const day = 24 * 60 * 60 * 1000;
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const original = offlineTab();
    await original.store.startup();
    await original.store.enqueue(first);
    const sent: Op[][] = [];
    let remote = emptySnapshot();
    t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
      if (url === "/api/snapshot") return Response.json(remote);
      const { ops } = JSON.parse(String(options.body)) as { ops: Op[] };
      sent.push(ops);
      if (sent.length <= 2) throw new TypeError("response lost after commit");
      for (const op of ops) remote = applyOp(remote, op);
      return Response.json({ snapshot: remote, results: ops.map(op => ({ op_id: op.op_id, ok: true })) });
    });

    // First submission is always allowed, even after a long offline period.
    now += 40 * day;
    await original.reconnect();
    now += 20 * day;
    await original.store.sendQueue();
    assert.deepEqual(sent, [[first], [first]]);
    original.events.dispatchEvent(new Event("offline"));
    await original.store.enqueue(second);

    // Another client removed the first item after its add was committed.
    // Reloading and retrying must not restart the receipt lifetime.
    now += 10 * day + (expired ? 1000 : 0);
    const reopened = offlineTab();
    await reopened.store.startup();
    await reopened.reconnect();
    assert.deepEqual(sent[2], expired ? [second] : [first, second]);
    assert.deepEqual(reopened.store.getState().queue, []);
    if (expired) {
      assert.deepEqual(items(reopened.store), ["filters"]);
      assert.match(reopened.store.getState().toasts[0].message, /30 days/);
    }
  });
}

test("keeps expired attempts until a fresh snapshot can replace the projection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const tab = offlineTab();
  await tab.store.startup();
  await tab.store.enqueue(first);
  let restored = false;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!restored) throw new TypeError("connection lost");
    assert.equal(url, "/api/snapshot");
    return Response.json(serverSnapshot);
  });
  await tab.reconnect();
  now += 31 * 24 * 60 * 60 * 1000;
  await tab.store.sendQueue();
  assert.deepEqual(tab.store.getState().queue, [first]);
  assert.deepEqual(items(tab.store), ["coffee"]);
  restored = true;
  await tab.store.sendQueue();
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), ["/api/ops", "/api/snapshot", "/api/snapshot"]);
  assert.deepEqual(tab.store.getState().queue, []);
  assert.deepEqual(items(tab.store), ["tea"]);
  assert.equal(tab.store.getState().undoTarget, null);
});

test("does not post a durable edit when recording the attempt failed", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = offlineTab();
  await tab.store.startup();
  await tab.store.enqueue(first);
  let failing = true;
  abortTransactions(t, mode => failing && mode === "readwrite");
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    snapshot: applyOp(serverSnapshot, first), results: [{ op_id: first.op_id, ok: true }],
  }));
  await tab.reconnect();
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(tab.store.getState().queue, [first]);
  failing = false;
  await tab.store.sendQueue();
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(tab.store.getState().queue, []);
});

test("saving a previously sent memory-only edit preserves its initial receipt window", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const tab = offlineTab();
  await tab.store.startup();
  let failing = true;
  abortTransactions(t, mode => failing && mode === "readwrite");
  await tab.store.enqueue(first);
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/ops") throw new TypeError("lost reply");
    return Response.json(serverSnapshot);
  });
  await tab.reconnect();
  assert.equal(tab.store.getState().hasVolatileEdits, true);
  tab.events.dispatchEvent(new Event("offline"));
  now += 20 * 24 * 60 * 60 * 1000;
  failing = false;
  await tab.store.recheck();
  assert.equal(tab.store.getState().hasVolatileEdits, false);
  const reopened = offlineTab();
  await reopened.store.startup();
  now += 11 * 24 * 60 * 60 * 1000;
  await reopened.reconnect();
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), ["/api/ops", "/api/snapshot"]);
  assert.deepEqual(items(reopened.store), ["tea"]);
  assert.match(reopened.store.getState().toasts[0].message, /30 days/);
});

test("a failed batch preparation cannot expire an unsent memory-only edit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const tab = offlineTab();
  await tab.store.startup();
  await tab.store.enqueue(first);
  let failing = true;
  abortTransactions(t, mode => failing && mode === "readwrite");
  await tab.store.enqueue(second);
  assert.equal(tab.store.getState().hasVolatileEdits, true);
  const sent: Op[] = [];
  let remote = emptySnapshot();
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url === "/api/snapshot") return Response.json(remote);
    const { ops } = JSON.parse(String(options.body)) as { ops: Op[] };
    sent.push(...ops);
    remote = ops.reduce(applyOp, remote);
    return Response.json({ snapshot: remote, results: ops.map(op => ({ op_id: op.op_id, ok: true })) });
  });
  await tab.reconnect();
  assert.deepEqual(sent, []);
  now += 31 * 24 * 60 * 60 * 1000;
  failing = false;
  await tab.store.sendQueue();
  assert.deepEqual(sent, [first, second]);
  assert.deepEqual(items(tab.store), ["coffee", "filters"]);
  assert.deepEqual(tab.store.getState().toasts, []);
});

for (const [description, failedWrites] of [
  ["sends an operation kept in memory before the next persisted operation", 1],
  ["sends two operations in order when both persist", 0],
  ["sends an operation kept in memory before the next memory-only operation", 2],
] as const) {
  test(description, { timeout: 5000 }, async t => {
    const tab = offlineTab();
    await tab.store.startup();
    let failuresRemaining: number = failedWrites;
    abortTransactions(t, mode => {
      if (mode !== "readwrite" || failuresRemaining === 0) return false;
      failuresRemaining--;
      return true;
    });
    const edit: Op = { op_id: second.op_id, type: "update_item", id: first.id, fields: { title: "dark roast" } };
    const sent: Op[] = [];
    let snapshot = emptySnapshot();
    t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
      assert.equal(url, "/api/ops");
      const { ops } = JSON.parse(options.body as string) as { ops: Op[] };
      sent.push(...ops);
      const results = ops.map(op => {
        const ok = op.type !== "update_item" || snapshot.items.some(item => item.id === op.id);
        if (ok) snapshot = applyOp(snapshot, op);
        return { op_id: op.op_id, ok };
      });
      return Response.json({ snapshot, results });
    });

    await Promise.all([tab.store.enqueue(first), tab.store.enqueue(edit)]);
    assert.equal(failuresRemaining, 0);
    assert.deepEqual(tab.store.getState().queue, [first, edit]);
    assert.equal(tab.store.getState().snapshot?.items[0]?.title, "dark roast");

    const db = await openBasketDB();
    const persisted = await readLocal(db);
    db.close();
    assert.deepEqual(persisted.queue, failedWrites === 2 ? [] : [first, edit]);

    await tab.reconnect();

    assert.deepEqual(sent, [first, edit]);
    assert.deepEqual(tab.store.getState().queue, []);
    assert.equal(tab.store.getState().snapshot?.items[0]?.title, "dark roast");
  });
}

test("keeps a newer operation response when another tab sends during a reconnect refresh", { timeout: 5000 }, async t => {
  const refreshing = offlineTab();
  const editing = offlineTab();
  await Promise.all([refreshing.store.startup(), editing.store.startup()]);
  const refreshStarted = signal();
  const releaseRefresh = signal();
  const committed = applyOp(serverSnapshot, first);
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url === "/api/snapshot") {
      refreshStarted.resolve();
      await releaseRefresh.promise;
      return Response.json(serverSnapshot);
    }
    assert.equal(url, "/api/ops");
    assert.deepEqual(JSON.parse(options.body as string), { ops: [first] });
    return Response.json({ snapshot: committed, results: [{ op_id: first.op_id, ok: true }] });
  });

  const refreshed = refreshing.reconnect();
  await refreshStarted.promise;
  await editing.store.enqueue(first);
  await editing.reconnect();
  assert.deepEqual(editing.store.getState().snapshot, committed);
  releaseRefresh.resolve();
  await refreshed;
  assert.deepEqual(refreshing.store.getState().snapshot, committed);
});

test("discards a reconnect response after sign-out starts", { timeout: 5000 }, async t => {
  const tab = offlineTab();
  await tab.store.startup();
  const refreshStarted = signal();
  const releaseRefresh = signal();
  const releaseLogout = signal();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/auth/logout") {
      await releaseLogout.promise;
      return new Response(null, { status: 204 });
    }
    assert.equal(url, "/api/snapshot");
    refreshStarted.resolve();
    await releaseRefresh.promise;
    return Response.json(serverSnapshot);
  });

  const refreshed = tab.reconnect();
  await refreshStarted.promise;
  const signedOut = tab.store.signOut();
  try {
    releaseRefresh.resolve();
    await refreshed;
    assert.equal(tab.store.getState().signedOut, true);
    assert.equal(tab.store.getState().snapshot, null);
    const db = await openBasketDB();
    const local = await readLocal(db);
    db.close();
    assert.equal(local.snapshot, null);
  } finally {
    releaseLogout.resolve();
    await signedOut;
  }
});

test("reloads both tabs' offline changes in insertion order", async () => {
  {
    const { store: a } = offlineTab();
    const { store: b } = offlineTab();
    await Promise.all([a.startup(), b.startup()]);
    await a.enqueue(first);
    await b.enqueue(second);
  }

  const { store: reloaded } = offlineTab();
  await reloaded.startup();
  assert.deepEqual(reloaded.getState().queue, [first, second]);
  assert.deepEqual(items(reloaded), ["coffee", "filters"]);
});

test("commits an acknowledgement without removing another tab's queued operation", { timeout: 5000 }, async t => {
  const { store: a, events: aEvents } = offlineTab();
  const { store: b, events: bEvents } = offlineTab();
  await Promise.all([a.startup(), b.startup()]);

  const requestStarted = signal();
  const releaseResponse = signal();
  const sent: Op[] = [];
  let snapshot = emptySnapshot();
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "/api/ops");
    const { ops } = JSON.parse(options.body as string) as { ops: Op[] };
    if (sent.length === 0) {
      requestStarted.resolve();
      await releaseResponse.promise;
    }
    for (const op of ops) snapshot = applyOp(snapshot, op);
    sent.push(...ops);
    return Response.json({ snapshot, results: ops.map(op => ({ op_id: op.op_id, ok: true })) });
  });

  await a.enqueue(first);
  aEvents.dispatchEvent(new Event("online"));
  await requestStarted.promise;
  await b.enqueue(second);
  aEvents.dispatchEvent(new Event("offline"));
  const firstSynced = synced(a);
  releaseResponse.resolve();
  await firstSynced;

  const { store: reloaded } = offlineTab();
  await reloaded.startup();
  assert.deepEqual(reloaded.getState().queue, [second]);
  assert.deepEqual(items(reloaded), ["coffee", "filters"]);

  bEvents.dispatchEvent(new Event("online"));
  await synced(b);
  assert.deepEqual(sent, [first, second]);

  const { store: finalReload } = offlineTab();
  await finalReload.startup();
  assert.deepEqual(finalReload.getState().queue, []);
  assert.deepEqual(items(finalReload), ["coffee", "filters"]);
});
