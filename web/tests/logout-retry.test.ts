import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import "fake-indexeddb/auto";
import { clearLocal, openBasketDB, readLocal } from "../src/data/db.ts";
import { emptySnapshot } from "../src/data/logic.ts";
import { Store } from "../src/data/store.ts";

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

test("treats a 401 from logout as already signed out", { timeout: 5000 }, async t => {
  server(t, () => new Response(null, { status: 401 }));
  const tab = new Store();
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, false);
});

test("does not start a sign-out retry loop after a successful logout", { timeout: 5000 }, async t => {
  const { calls } = server(t, () => new Response(null, { status: 204 }));
  const tab = new Store();
  await tab.signOut();
  assert.equal(tab.getState().logoutPending, false);
  assert.deepEqual(calls, ["/auth/logout"]);
});
