import assert from "node:assert/strict";
import { test } from "node:test";
import "fake-indexeddb/auto";
import { emptySnapshot } from "../src/data/logic.ts";
import { Store } from "../src/data/store.ts";

const offersUndo = (store: Store) => {
  const { snapshot, undoTarget } = store.getState();
  return Boolean(snapshot?.can_undo && undoTarget !== null);
};

async function settle(store: Store) {
  while (store.getState().sending) await new Promise(r => setTimeout(r, 5));
}

async function tab(t: { mock: { method: (o: object, n: string, f: (u: string, i?: RequestInit) => Promise<Response>) => unknown } }, online: boolean) {
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    const snapshot = { ...emptySnapshot(), can_undo: true };
    if (!init?.body) return Response.json(snapshot);
    const { ops } = JSON.parse(String(init.body)) as { ops: { op_id: string }[] };
    return Response.json({ results: ops.map(op => ({ op_id: op.op_id, ok: true })), snapshot });
  });
  const events = new EventTarget();
  Object.assign(globalThis, { window: events, document: new EventTarget() });
  const store = new Store();
  await store.startup();
  if (!online) events.dispatchEvent(new Event("offline"));
  return store;
}

for (const online of [false, true]) {
  test(`changing time zone never offers undo for a previous edit (${online ? "online" : "offline"})`, async t => {
    const store = await tab(t, online);
    await store.enqueue({ op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", type: "set_time_zone", time_zone: "UTC" });
    assert.equal(offersUndo(store), false);
    await settle(store);
  });

  test(`time zone change dismisses an earlier undo prompt (${online ? "online" : "offline"})`, async t => {
    const store = await tab(t, online);
    await store.enqueue({ op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW", type: "set_time_zone", time_zone: "UTC" });
    await store.enqueue({ op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAX", type: "add_item", id: "milk", fields: { title: "Milk" } });
    assert.equal(store.getState().undoTarget, "01ARZ3NDEKTSV4RRFFQ69G5FAX");
    await store.enqueue({ op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAY", type: "set_time_zone", time_zone: "Europe/Istanbul" });
    assert.equal(store.getState().undoTarget, null);
    await settle(store);
  });
}
