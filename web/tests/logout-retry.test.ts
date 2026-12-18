import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import "fake-indexeddb/auto";
import { forceCloseDatabase } from "fake-indexeddb";
import { unwrap } from "idb";
import type { IDBPDatabase } from "idb";
import { clearLocal, openBasketDB, readLocal, readPendingLogout, writeLocal } from "../src/data/db.ts";
import { emptySnapshot } from "../src/data/logic.ts";
import { gateFor, Store } from "../src/data/store.ts";
import type { Op } from "../src/types.ts";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const privateSnapshot = { ...emptySnapshot(), today: "2026-12-18" };

beforeEach(async () => {
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  const db = await openBasketDB();
  await clearLocal(db);
  db.close();
});

function server(t: { mock: { method: typeof import("node:test").mock.method } }, logout: () => Promise<Response> | Response) {
  const calls: string[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    return url === "/auth/logout" ? logout() : Response.json(privateSnapshot);
  });
  return { calls, fetch };
}

const failures: [string, () => Response | Promise<Response>][] = [
  ["an HTTP 5xx", () => new Response(null, { status: 503 })],
  ["a network error", () => { throw new TypeError("Failed to fetch"); }],
];

for (const [name, failure] of failures) {
  test(`failed logout (${name}) cannot silently restore private data on reload`, { timeout: 5000 }, async t => {
    let failing = true;
    const { calls } = server(t, () => (failing ? failure() : new Response(null, { status: 204 })));
    const tab = new Store();
    await tab.startup();
    assert.deepEqual(tab.getState().snapshot, privateSnapshot);

    await tab.signOut();
    assert.equal(tab.getState().signedOut, true);
    assert.equal(tab.getState().logoutPending, true);
    assert.equal(tab.getState().snapshot, null);

    calls.length = 0;
    const reload = new Store();
    await reload.startup();
    assert.equal(reload.getState().signedOut, true);
    assert.equal(reload.getState().logoutPending, true);
    assert.equal(reload.getState().snapshot, null);
    assert.ok(!calls.includes("/api/snapshot"), "snapshot must not be fetched before logout succeeds");
    const db = await openBasketDB();
    assert.equal((await readLocal(db)).snapshot, null);
    db.close();

    failing = false;
    await reload.finishLogout();
    assert.equal(reload.getState().logoutPending, false);
    assert.equal(reload.getState().signedOut, true);
    await tab.finishLogout();
    assert.equal(tab.getState().logoutPending, false);
    assert.ok(!calls.includes("/api/snapshot"));
  });
}

test("a successful retry clears the marker and allows a fresh session", { timeout: 5000 }, async t => {
  let failing = true;
  const { calls } = server(t, () => new Response(null, { status: failing ? 503 : 204 }));
  const tab = new Store();
  await tab.startup();
  await tab.signOut();
  failing = false;
  await tab.finishLogout();
  assert.equal(tab.getState().logoutPending, false);

  calls.length = 0;
  const reload = new Store();
  await reload.startup();
  assert.equal(reload.getState().logoutPending, false);
  assert.equal(reload.getState().signedOut, false);
  assert.ok(calls.includes("/api/snapshot"));
  assert.ok(!calls.includes("/auth/logout"));
  assert.deepEqual(reload.getState().snapshot, privateSnapshot);
});

test("retries the logout when the connection returns, before any snapshot fetch", { timeout: 5000 }, async t => {
  const connectivity = { onLine: false };
  Object.defineProperty(globalThis, "navigator", { value: connectivity, configurable: true });
  const events = new EventTarget();
  Object.assign(globalThis, { window: events, document: new EventTarget() });
  const { calls } = server(t, () => {
    if (!connectivity.onLine) throw new TypeError("Failed to fetch");
    return new Response(null, { status: 204 });
  });
  const store = new Store();
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");

  await store.signOut();
  assert.equal(store.getState().logoutPending, true);
  assert.deepEqual(calls, ["/auth/logout"]);
  calls.length = 0;
  await new Promise<void>(resolve => {
    const unsubscribe = store.subscribe(() => {
      if (store.getState().logoutPending) return;
      unsubscribe();
      resolve();
    });
    connectivity.onLine = true;
    events.dispatchEvent(new Event("online"));
  });
  assert.deepEqual(calls, ["/auth/logout"]);
  assert.equal(store.getState().signedOut, true);
});

test("does not start a sign-out retry loop after a successful logout", { timeout: 5000 }, async t => {
  const { calls } = server(t, () => new Response(null, { status: 204 }));
  const tab = new Store();
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, false);
  assert.deepEqual(calls, ["/auth/logout"]);
});

for (const [name, status] of [["a proxy 401", 401], ["a 200 page", 200], ["a 302 redirect", 302]] as const) {
  test(`keeps the marker when logout answers ${name} instead of 204`, { timeout: 5000 }, async t => {
    let answer: number = status;
    const { calls } = server(t, () => new Response(null, { status: answer }));
    const tab = new Store();
    await tab.startup();
    await tab.signOut();
    assert.equal(tab.getState().logoutPending, true);

    const reload = new Store();
    await reload.startup();
    assert.equal(reload.getState().logoutPending, true);
    assert.equal(reload.getState().snapshot, null);
    assert.ok(!calls.slice(1).includes("/api/snapshot"));

    answer = 204;
    await reload.finishLogout();
    await tab.finishLogout();
    assert.equal(reload.getState().logoutPending, false);
    assert.equal(tab.getState().logoutPending, false);
  });
}

test("rejects redirected logout responses at the fetch level", { timeout: 5000 }, async t => {
  const { fetch } = server(t, () => new Response(null, { status: 204 }));
  const tab = new Store();
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, false);
  const [, options] = fetch.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(options.redirect, "error");
});

function reconnecting() {
  const events = new EventTarget();
  Object.assign(globalThis, { window: events, document: new EventTarget() });
  const store = new Store();
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");
  return { store, events };
}

test("an online event before startup does not fetch or cache private data while a logout is pending", { timeout: 5000 }, async t => {
  let answer = 503;
  const { calls } = server(t, () => new Response(null, { status: answer }));
  const tab = new Store();
  await tab.startup();
  await tab.signOut();
  calls.length = 0;

  // Startup is still waiting on the service worker when the browser reconnects.
  const early = reconnecting();
  early.events.dispatchEvent(new Event("online"));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!calls.includes("/api/snapshot"), "no snapshot request before the logout succeeds");
  assert.equal(early.store.getState().snapshot, null);
  assert.equal(early.store.getState().logoutPending, true);
  const db = await openBasketDB();
  assert.equal((await readLocal(db)).snapshot, null);
  db.close();

  answer = 204;
  await early.store.finishLogout();
  await tab.finishLogout();
  assert.equal(early.store.getState().logoutPending, false);
});

test("an open peer tab enters the pending gate when another tab signs out", { timeout: 5000 }, async t => {
  let answer = 503;
  const { calls } = server(t, () => new Response(null, { status: answer }));
  const peer = new Store();
  await peer.startup();
  assert.deepEqual(peer.getState().snapshot, privateSnapshot);

  const tab = new Store();
  await tab.startup();
  await tab.signOut();
  calls.length = 0;

  await peer.sendQueue(true);
  assert.equal(peer.getState().signedOut, true);
  assert.equal(peer.getState().logoutPending, true);
  assert.equal(peer.getState().snapshot, null);
  assert.ok(!calls.includes("/api/snapshot"));

  answer = 204;
  await peer.finishLogout();
  await tab.finishLogout();
});

test("a stale retry in another tab does not sign out a newer session", { timeout: 5000 }, async t => {
  let answer = 503;
  const { calls } = server(t, () => new Response(null, { status: answer }));
  const first = new Store();
  await first.startup();
  await first.signOut();
  const second = new Store();
  await second.startup();
  assert.equal(second.getState().logoutPending, true);

  answer = 204;
  await second.finishLogout();
  assert.equal(second.getState().logoutPending, false);

  // Intentional sign-in: a new session starts.
  const session = new Store();
  await session.startup();
  assert.deepEqual(session.getState().snapshot, privateSnapshot);

  calls.length = 0;
  await first.finishLogout();
  assert.ok(!calls.includes("/auth/logout"), "the old retry must not post logout");
  assert.equal(first.getState().logoutPending, false);
  assert.deepEqual(session.getState().snapshot, privateSnapshot);
});

test("keeps sign-in unavailable until the persisted marker is removed", { timeout: 5000 }, async t => {
  const { calls } = server(t, () => new Response(null, { status: 204 }));
  const transaction = IDBDatabase.prototype.transaction;
  let failing = false;
  t.mock.method(IDBDatabase.prototype, "transaction", function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
    if (failing && args[0] === "meta" && args[1] === "readwrite") throw new DOMException("closed", "InvalidStateError");
    return transaction.apply(this, args);
  });
  const tab = new Store();
  await tab.startup();
  failing = true;
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, true, "server confirmed but the marker is still stored");
  assert.equal(calls.filter(url => url === "/auth/logout").length, 1);

  const db = await openBasketDB();
  assert.notEqual(await readPendingLogout(db), undefined);
  db.close();

  failing = false;
  await tab.finishLogout();
  assert.equal(tab.getState().logoutPending, false);
  assert.equal(calls.filter(url => url === "/auth/logout").length, 1, "local cleanup retries without a second logout");
  const check = await openBasketDB();
  assert.equal(await readPendingLogout(check), undefined);
  check.close();

  calls.length = 0;
  const login = new Store();
  await login.startup();
  assert.ok(!calls.includes("/auth/logout"));
  assert.deepEqual(login.getState().snapshot, privateSnapshot);
});

test("a failed marker read blocks private sync and offers a retry", { timeout: 5000 }, async t => {
  const { calls } = server(t, () => new Response(null, { status: 204 }));
  const transaction = IDBDatabase.prototype.transaction;
  let failing = true;
  t.mock.method(IDBDatabase.prototype, "transaction", function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
    if (failing) throw new DOMException("closed", "InvalidStateError");
    return transaction.apply(this, args);
  });
  const tab = new Store();
  await tab.startup();
  assert.equal(tab.getState().syncBlocked, true);
  assert.equal(tab.getState().snapshot, null);
  assert.deepEqual(calls, []);

  await tab.sendQueue(true);
  assert.deepEqual(calls, [], "still no private request while the marker is unknown");

  failing = false;
  await tab.recheck();
  assert.equal(tab.getState().syncBlocked, false);
  assert.deepEqual(tab.getState().snapshot, privateSnapshot);
});

function failTransactions(t: { mock: { method: typeof import("node:test").mock.method } }, fails: (args: Parameters<IDBDatabase["transaction"]>) => boolean) {
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, "transaction", function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
    if (fails(args)) throw new DOMException("closed", "InvalidStateError");
    return transaction.apply(this, args);
  });
}

test("a rejected database open blocks private sync and can be retried", { timeout: 5000 }, async t => {
  let answer = 503;
  const { calls } = server(t, () => new Response(null, { status: answer }));
  const tab = new Store();
  await tab.startup();
  await tab.signOut();
  calls.length = 0;

  const open = t.mock.method(indexedDB, "open", () => {
    throw new DOMException("version", "VersionError");
  });
  const reload = new Store();
  await reload.startup();
  assert.equal(reload.getState().syncBlocked, true);
  assert.equal(reload.getState().snapshot, null);
  assert.ok(!calls.includes("/api/snapshot"));

  open.mock.restore();
  await reload.recheck();
  assert.equal(reload.getState().syncBlocked, false, "the rejected open is not cached");
  assert.equal(reload.getState().logoutPending, true);
  assert.equal(reload.getState().snapshot, null);
  assert.ok(!calls.includes("/api/snapshot"));

  answer = 204;
  await reload.finishLogout();
  await tab.finishLogout();
});

test("a failed purge is retried together with the logout", { timeout: 5000 }, async t => {
  const { calls } = server(t, () => new Response(null, { status: 204 }));
  let failing = false;
  failTransactions(t, args => failing && Array.isArray(args[0]) && args[1] === "readwrite");
  const tab = new Store();
  await tab.startup();
  failing = true;
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, true, "not finished: the cache is still stored");
  assert.ok(!calls.includes("/auth/logout"));

  failing = false;
  await tab.finishLogout();
  assert.equal(tab.getState().logoutPending, false);
  assert.equal(calls.filter(url => url === "/auth/logout").length, 1);
  const db = await openBasketDB();
  assert.equal((await readLocal(db)).snapshot, null);
  assert.equal(await readPendingLogout(db), undefined);
  db.close();
});

test("a stale cleanup does not remove a newer pending sign-out", { timeout: 5000 }, async t => {
  let answer = 204;
  const { calls } = server(t, () => new Response(null, { status: answer }));
  let failing = false;
  failTransactions(t, args => failing && args[0] === "meta" && args[1] === "readwrite");
  const stale = new Store();
  await stale.startup();
  failing = true;
  await stale.signOut();
  assert.equal(stale.getState().logoutPending, true);
  failing = false;

  const other = new Store();
  await other.startup();
  await other.finishLogout();
  const session = new Store();
  await session.startup();
  assert.deepEqual(session.getState().snapshot, privateSnapshot);
  answer = 503;
  await session.signOut();
  assert.equal(session.getState().logoutPending, true);

  calls.length = 0;
  await stale.finishLogout();
  const db = await openBasketDB();
  assert.notEqual(await readPendingLogout(db), undefined, "the newer marker survives");
  db.close();
  assert.equal(stale.getState().logoutPending, true);
  const reload = new Store();
  await reload.startup();
  assert.equal(reload.getState().snapshot, null);
  assert.ok(!calls.includes("/api/snapshot"));

  answer = 204;
  await session.finishLogout();
  await stale.finishLogout();
  await reload.finishLogout();
  assert.equal(stale.getState().logoutPending, false);
});

test("an offline peer drops its private lists when it becomes visible after a sign-out", { timeout: 5000 }, async t => {
  let answer = 503;
  const { calls } = server(t, () => new Response(null, { status: answer }));
  const db = await openBasketDB();
  await writeLocal(db, { snapshot: privateSnapshot });
  db.close();

  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  Object.assign(globalThis, { window: new EventTarget(), document: doc });
  const peer = new Store();
  try {
    await peer.startup();
    assert.deepEqual(peer.getState().snapshot, privateSnapshot);

    // No sign-out happened: the cached lists stay.
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(peer.getState().snapshot, privateSnapshot);

    Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
    const tab = new Store();
    await tab.signOut();
    Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
    calls.length = 0;
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(peer.getState().signedOut, true);
    assert.equal(peer.getState().logoutPending, true);
    assert.equal(peer.getState().snapshot, null);
    assert.ok(!calls.includes("/api/snapshot"));

    answer = 204;
    await tab.finishLogout();
    await peer.finishLogout();
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  }
});

test("overlapping tabs send one logout while the first is in flight", { timeout: 5000 }, async t => {
  let chain = Promise.resolve();
  const locks = {
    request: (_name: string, callback: () => Promise<void>) => {
      const run = chain.then(callback);
      chain = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true, locks }, configurable: true });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const { calls } = server(t, async () => {
    started();
    await held;
    return new Response(null, { status: 204 });
  });
  const first = new Store();
  const signingOut = first.signOut();
  await inFlight;

  const second = new Store();
  await second.startup();
  assert.equal(second.getState().logoutPending, true);
  assert.equal(calls.filter(url => url === "/auth/logout").length, 1, "the second tab waits for the first");

  release();
  await signingOut;
  await second.finishLogout();
  assert.equal(calls.filter(url => url === "/auth/logout").length, 1, "no second logout after the first completed");
  assert.equal(second.getState().logoutPending, false);
});

test("a stalled logout request times out and is retried", { timeout: 5000 }, async t => {
  let stall = true;
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    calls.push(url);
    if (url !== "/auth/logout") return Response.json(privateSnapshot);
    if (!stall) return new Response(null, { status: 204 });
    return new Promise<Response>((_, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
    });
  });
  const tab = new Store({ logoutTimeoutMs: 20 });
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, true);

  stall = false;
  await tab.finishLogout();
  assert.equal(tab.getState().logoutPending, false);
});

const edit: Op = { op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW", type: "add_item", id: "coffee", fields: { title: "coffee" } };

test("a stale purge retry leaves a newer session's data and does not sign it out", { timeout: 5000 }, async t => {
  const { calls } = server(t, () => new Response(null, { status: 204 }));
  let failing = false;
  failTransactions(t, args => failing && Array.isArray(args[0]) && args[1] === "readwrite");
  const stale = new Store();
  await stale.startup();
  failing = true;
  await stale.signOut();
  assert.equal(stale.getState().logoutPending, true);
  failing = false;

  const other = new Store();
  await other.startup();
  await other.signOut();
  assert.equal(other.getState().logoutPending, false);

  // Signed in again, and editing offline.
  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  const session = new Store();
  await session.startup();
  await session.enqueue(edit);
  const before = await openBasketDB();
  const saved = await readLocal(before);
  before.close();
  assert.deepEqual(saved.queue, [edit]);

  calls.length = 0;
  await stale.finishLogout();
  assert.ok(!calls.includes("/auth/logout"), "the old retry must not post logout");
  assert.equal(stale.getState().logoutPending, false);
  const after = await openBasketDB();
  const kept = await readLocal(after);
  after.close();
  assert.deepEqual(kept.queue, [edit]);
  assert.equal(kept.generation, saved.generation);
});

test("a failed write cannot publish a delayed snapshot past a pending sign-out", { timeout: 5000 }, async t => {
  let answer = 503;
  const snapshotAsked = signal();
  const releaseSnapshot = signal();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/auth/logout") return new Response(null, { status: answer });
    snapshotAsked.resolve();
    await releaseSnapshot.promise;
    return Response.json(privateSnapshot);
  });
  let failing = false;
  failTransactions(t, args => failing && Array.isArray(args[0]) && args[1] === "readwrite");

  const peer = new Store();
  const starting = peer.startup();
  await snapshotAsked.promise;

  const tab = new Store();
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, true);

  failing = true;
  releaseSnapshot.resolve();
  await starting;
  failing = false;
  assert.equal(peer.getState().snapshot, null);
  assert.equal(peer.getState().signedOut, true);
  assert.equal(peer.getState().logoutPending, true);

  answer = 204;
  await tab.finishLogout();
  await peer.finishLogout();
});

test("private lists are replaced by the retry gate whenever the sign-out state cannot be checked", { timeout: 5000 }, async t => {
  let answer = 503;
  server(t, () => new Response(null, { status: answer }));
  const db = await openBasketDB();
  await writeLocal(db, { snapshot: privateSnapshot });
  db.close();
  let failing = false;
  failTransactions(t, args => failing && args[1] !== "readwrite");

  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  Object.assign(globalThis, { window: new EventTarget(), document: doc });
  const peer = new Store();
  try {
    await peer.startup();
    assert.deepEqual(peer.getState().snapshot, privateSnapshot);
    assert.equal(gateFor(peer.getState()), null);

    Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
    const tab = new Store();
    await tab.signOut();
    Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });

    failing = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(peer.getState().syncBlocked, true);
    assert.equal(gateFor(peer.getState()), "check-failed", "lists stay hidden although a snapshot is in memory");

    failing = false;
    const gates: unknown[] = [];
    peer.subscribe(() => gates.push(gateFor(peer.getState())));
    await peer.recheck();
    assert.ok(!gates.includes(null), "no moment shows the lists before the state is verified");
    assert.equal(gateFor(peer.getState()), "logout-pending");
    assert.equal(peer.getState().snapshot, null);

    answer = 204;
    await tab.finishLogout();
    await peer.finishLogout();
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  }

  // Without a sign-out the offline data comes back after Try again.
  await openBasketDB().then(async handle => {
    await writeLocal(handle, { snapshot: privateSnapshot });
    handle.close();
  });
  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  const calm = new Store();
  await calm.startup();
  failing = true;
  await calm.sendQueue();
  await calm.recheck();
  assert.equal(gateFor(calm.getState()), "check-failed");
  failing = false;
  await calm.recheck();
  assert.equal(gateFor(calm.getState()), null);
  assert.deepEqual(calm.getState().snapshot, privateSnapshot);
});

test("becoming visible after a transient startup read failure loads the lists", { timeout: 5000 }, async t => {
  const { calls } = server(t, () => new Response(null, { status: 204 }));
  let failing = true;
  failTransactions(t, args => failing && args[1] !== "readwrite");
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  Object.assign(globalThis, { window: new EventTarget(), document: doc });
  try {
    const tab = new Store();
    await tab.startup();
    assert.equal(tab.getState().syncBlocked, true);
    assert.equal(calls.length, 0);

    failing = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(tab.getState().syncBlocked, false);
    assert.ok(calls.includes("/api/snapshot"));
    assert.deepEqual(tab.getState().snapshot, privateSnapshot);
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  }
});

async function closeConnection(store: Store): Promise<void> {
  // Make sure a connection is cached, then terminate it the way a browser can.
  const open = Reflect.get(Store.prototype, "db") as () => Promise<IDBPDatabase>;
  forceCloseDatabase(unwrap(await open.call(store)) as never);
}

test("a blocked sign-out check stops the sender from repeating an acknowledged batch", { timeout: 5000 }, async t => {
  let answer = 503;
  let sent = 0;
  const firstSent = signal();
  const releaseFirst = signal();
  let failing = false;
  failTransactions(t, args => failing && Array.isArray(args[0]));
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/auth/logout") return new Response(null, { status: answer });
    assert.equal(url, "/api/ops");
    sent += 1;
    if (sent === 1) {
      firstSent.resolve();
      await releaseFirst.promise;
    }
    // Safety net: storage "recovers" so a looping sender cannot run forever.
    if (sent >= 5) failing = false;
    return Response.json({ snapshot: privateSnapshot, results: [{ op_id: edit.op_id, ok: true }] });
  });

  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  const peer = reconnecting();
  await peer.store.startup();
  await peer.store.enqueue(edit);
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  peer.events.dispatchEvent(new Event("online"));
  await firstSent.promise;

  const tab = new Store();
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, true);

  failing = true;
  releaseFirst.resolve();
  await new Promise<void>(resolve => {
    const done = () => (peer.store.getState().sending ? undefined : (unsubscribe(), resolve()));
    const unsubscribe = peer.store.subscribe(done);
    done();
  });
  assert.equal(peer.store.getState().syncBlocked, true);
  assert.equal(sent, 1, "no second request while the sign-out state is unknown");

  failing = false;
  await peer.store.recheck();
  assert.equal(sent, 1);
  assert.equal(peer.store.getState().logoutPending, true);
  assert.equal(peer.store.getState().snapshot, null);

  answer = 204;
  await tab.finishLogout();
  await peer.store.finishLogout();
});

test("a terminated database connection is reopened by sign-out retries", { timeout: 5000 }, async t => {
  let answer = 204;
  const { calls } = server(t, () => new Response(null, { status: answer }));

  // Closed before the purge.
  const first = new Store();
  await first.startup();
  await closeConnection(first);
  await first.signOut();
  assert.equal(first.getState().logoutPending, false);
  assert.equal(calls.filter(url => url === "/auth/logout").length, 1);
  const db = await openBasketDB();
  assert.equal((await readLocal(db)).snapshot, null);
  assert.equal(await readPendingLogout(db), undefined);
  db.close();

  // Closed after a failed logout.
  answer = 503;
  const second = new Store();
  await second.startup();
  await second.signOut();
  assert.equal(second.getState().logoutPending, true);
  await closeConnection(second);
  answer = 204;
  await second.finishLogout();
  assert.equal(second.getState().logoutPending, false);
  const check = await openBasketDB();
  assert.equal(await readPendingLogout(check), undefined);
  check.close();
});

test("Try again reopens a terminated connection and shows the lists when nothing was signed out", { timeout: 5000 }, async t => {
  server(t, () => new Response(null, { status: 204 }));
  const db = await openBasketDB();
  await writeLocal(db, { snapshot: privateSnapshot });
  db.close();
  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true });
  const tab = new Store();
  await tab.startup();
  assert.deepEqual(tab.getState().snapshot, privateSnapshot);
  await closeConnection(tab);
  await tab.recheck();
  assert.equal(gateFor(tab.getState()), null);
  assert.deepEqual(tab.getState().snapshot, privateSnapshot);
});
