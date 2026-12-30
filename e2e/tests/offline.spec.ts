import { expect, itemRow, quickAdd, snapshot, test } from "./fixtures.ts";
import type { Op } from "../../web/src/types.ts";

test("renders server changes after an offline startup with no pending edits", async ({ page, context, signIn }) => {
  await signIn();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await context.setOffline(true);
  const reload = await page.reload();
  expect(reload?.fromServiceWorker()).toBe(true);
  const status = page.getByTestId("sync-status");
  await expect(status).toHaveText("Offline");
  await expect(page.getByTestId("tab-shopping")).toBeVisible();
  await expect(itemRow(page, "tea")).toHaveCount(0);

  const op: Op = {
    op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    type: "add_item",
    id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
    fields: { title: "tea" },
  };
  const write = await page.request.post("/api/ops", {
    headers: { "X-Basket-Request": "1" },
    data: { ops: [op] },
  });
  await expect(write).toBeOK();
  expect((await snapshot(page)).items).toMatchObject([{ title: "tea" }]);

  await context.setOffline(false);
  await expect(itemRow(page, "tea")).toBeVisible();
  await expect(status).toHaveText("Synced");
});

test("reloads queued changes offline and applies them exactly once after reconnect", async ({ page, context, signIn }) => {
  await signIn();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await quickAdd(page, "coffee");
  const coffee = itemRow(page, "coffee");
  const filters = itemRow(page, "coffee filters");
  const status = page.getByTestId("sync-status");
  await expect(coffee).toBeVisible();
  await expect(status).toHaveText("Synced");
  const coffeeId = await coffee.getAttribute("data-item-id");
  expect(coffeeId).toBeTruthy();

  await context.setOffline(true);
  await expect(status).toHaveText("Offline");
  await quickAdd(page, "coffee filters");
  await expect(filters).toBeVisible();
  const filtersId = await filters.getAttribute("data-item-id");
  expect(filtersId).toBeTruthy();
  await coffee.getByTestId("bought-button").click();
  await page.getByRole("dialog", { name: "Bought: coffee" }).getByRole("button", { name: "Skip" }).click();
  await expect(coffee).toHaveCount(0);
  await expect(status).toHaveText("Offline · 2 pending");

  const remoteBefore = await snapshot(page);
  expect(remoteBefore.items).toMatchObject([{ id: coffeeId, status: "open" }]);
  expect(remoteBefore.purchases).toEqual([]);

  const reload = await page.reload();
  expect(reload?.fromServiceWorker()).toBe(true);
  await expect(status).toHaveText("Offline · 2 pending");
  await expect(filters).toHaveAttribute("data-item-id", filtersId!);
  await expect(coffee).toHaveCount(0);
  await page.getByTestId("tab-bought").click();
  await expect(coffee).toHaveAttribute("data-item-id", coffeeId!);
  await coffee.getByRole("button", { name: "coffee", exact: true }).click();
  const history = page.getByRole("dialog", { name: "coffee" })
    .getByRole("group", { name: "Purchase history" });
  await expect(history.getByTestId("delete-purchase")).toHaveCount(1);

  await context.setOffline(false);
  await expect(status).toHaveText("Synced");
  const remoteAfter = await snapshot(page);
  expect(remoteAfter.items).toMatchObject([
    { id: filtersId, title: "coffee filters", list: "shopping", status: "open" },
    { id: coffeeId, title: "coffee", list: "shopping", status: "bought" },
  ]);
  expect(remoteAfter.purchases).toMatchObject([{ item_id: coffeeId, quantity: 1 }]);
});

test("resuming an offline sheet preserves drafts and refreshes untouched fields", async ({ page, context, signIn }) => {
  await signIn();
  await quickAdd(page, "tea, original");
  const status = page.getByTestId("sync-status");
  await expect(itemRow(page, "tea")).toBeVisible();
  await expect(status).toHaveText("Synced");
  const other = await context.newPage();
  await other.goto(page.url());
  await expect(itemRow(other, "tea")).toBeVisible();
  await expect(other.getByTestId("sync-status")).toHaveText("Synced");

  await context.setOffline(true);
  await expect(status).toHaveText("Offline");
  await itemRow(page, "tea").getByRole("button", { name: "tea", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "tea" });
  await sheet.getByLabel("Notes").fill("draft");
  await itemRow(other, "tea").getByRole("button", { name: "tea", exact: true }).click();
  const peer = other.getByRole("dialog", { name: "tea" });
  await peer.getByLabel("Quantity").fill("4");
  await peer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(other.getByTestId("sync-status")).toHaveText("Offline · 1 pending");
  await other.close();

  await page.bringToFront();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(sheet.getByLabel("Quantity")).toHaveValue("4");
  await expect(sheet.getByLabel("Notes")).toHaveValue("draft");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(status).toHaveText("Offline · 2 pending");
  await context.setOffline(false);
  await expect(status).toHaveText("Synced");
  expect((await snapshot(page)).items).toMatchObject([{ title: "tea", notes: "draft", quantity: 4 }]);
});

test("an offline check-off keeps its local calendar day and the quantity shown at purchase", async ({ page, context, signIn }) => {
  await signIn();
  await quickAdd(page, "tea");
  const row = itemRow(page, "tea");
  await row.getByRole("button", { name: "tea", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "tea" });
  await sheet.getByLabel("Quantity").fill("2");
  await sheet.getByLabel("Recurring days").fill("7");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(row).toContainText("×2");
  const status = page.getByTestId("sync-status");
  await expect(status).toHaveText("Synced");
  const id = await row.getAttribute("data-item-id");
  expect(id).toBeTruthy();
  expect((await snapshot(page)).time_zone).toBe("Europe/Istanbul");

  await context.setOffline(true);
  await expect(status).toHaveText("Offline");
  await page.clock.setFixedTime("2026-11-23T22:30:00Z");
  await row.getByTestId("bought-button").click();
  await page.getByRole("button", { name: "Skip" }).click();
  await expect(status).toHaveText("Offline · 1 pending");

  const update: Op = { op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAZ", type: "update_item", id: id!, fields: { quantity: 5 } };
  await expect(await page.request.post("/api/ops", {
    headers: { "X-Basket-Request": "1" },
    data: { ops: [update] },
  })).toBeOK();
  await page.clock.setFixedTime("2026-11-24T22:30:00Z");
  await page.reload();
  await expect(status).toHaveText("Offline · 1 pending");
  await context.setOffline(false);
  await expect(status).toHaveText("Synced");
  const synced = await snapshot(page);
  expect(synced.purchases).toMatchObject([{ item_id: id, date: "2026-11-24", quantity: 2 }]);
  expect(synced.items).toMatchObject([{ id, quantity: 5, due_date: "2026-12-01" }]);
});

test("warns about memory-only changes until a local retry saves them offline", async ({ page, context, signIn }) => {
  await signIn();
  await expect(page.getByTestId("sync-status")).toHaveText("Synced");
  await context.setOffline(true);
  await expect(page.getByTestId("sync-status")).toHaveText("Offline");
  await page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      if (args[1] === "readwrite") queueMicrotask(() => tx.abort());
      return tx;
    };
    window.addEventListener("restore-storage", () => { IDBDatabase.prototype.transaction = transaction; });
  });

  await quickAdd(page, "tea");
  await expect(itemRow(page, "tea")).toBeVisible();
  await expect(page.getByText("Change saved.")).toHaveCount(0);
  const warning = page.getByRole("alert");
  await expect(warning).toContainText("only in this tab");
  await page.evaluate(() => window.dispatchEvent(new Event("restore-storage")));
  await expect(warning).toHaveCount(0);

  await page.reload();
  await expect(itemRow(page, "tea")).toBeVisible();
  await expect(page.getByTestId("sync-status")).toHaveText("Offline · 1 pending");
});

test("Undo after a rejected offline edit leaves another tab's deletion alone", async ({ page, context, signIn }) => {
  await signIn();
  await quickAdd(page, "tea");
  const row = itemRow(page, "tea");
  const status = page.getByTestId("sync-status");
  await expect(row).toBeVisible();
  await expect(status).toHaveText("Synced");
  const id = await row.getAttribute("data-item-id");
  expect(id).toBeTruthy();

  await context.setOffline(true);
  await expect(status).toHaveText("Offline");
  await row.getByRole("button", { name: "tea", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "tea" });
  await sheet.getByLabel("Quantity").fill("2");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(status).toHaveText("Offline · 1 pending");
  await page.getByTestId("undo-button").click();
  await expect(status).toHaveText("Offline · 2 pending");

  const removal: Op = { op_id: "01ARZ3NDEKTSV4RRFFQ69G5FAZ", type: "remove_item", id: id! };
  const write = await page.request.post("/api/ops", {
    headers: { "X-Basket-Request": "1" },
    data: { ops: [removal] },
  });
  await expect(write).toBeOK();
  expect((await snapshot(page)).items).toEqual([]);

  await context.setOffline(false);
  await expect(status).toHaveText("Synced");
  expect((await snapshot(page)).items).toEqual([]);
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId("undo-button")).toHaveCount(0);
});

test("restores two closed tabs' offline edits and sends them once when both tabs reconnect", async ({ page, context, signIn }) => {
  await signIn();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  const url = page.url();
  const second = await context.newPage();
  await second.goto(url);
  const firstStatus = page.getByTestId("sync-status");
  const secondStatus = second.getByTestId("sync-status");
  await expect(secondStatus).toHaveText("Synced");

  await context.setOffline(true);
  await expect(firstStatus).toHaveText("Offline");
  await expect(secondStatus).toHaveText("Offline");
  await quickAdd(page, "coffee");
  await expect(firstStatus).toHaveText("Offline · 1 pending");
  await quickAdd(second, "filters");
  await expect(secondStatus).toHaveText("Offline · 2 pending");
  await Promise.all([page.close(), second.close()]);

  const reloaded = await context.newPage();
  const other = await context.newPage();
  await Promise.all([reloaded.goto(url), other.goto(url)]);
  for (const tab of [reloaded, other]) {
    await expect(tab.getByTestId("sync-status")).toHaveText("Offline · 2 pending");
    await expect(itemRow(tab, "coffee")).toBeVisible();
    await expect(itemRow(tab, "filters")).toBeVisible();
  }

  const sent: Op[] = [];
  context.on("request", request => {
    if (request.url() === new URL("/api/ops", url).href && request.method() === "POST") {
      sent.push(...(request.postDataJSON() as { ops: Op[] }).ops);
    }
  });
  await context.setOffline(false);
  await expect(reloaded.getByTestId("sync-status")).toHaveText("Synced");
  await expect(other.getByTestId("sync-status")).toHaveText("Synced");
  expect(sent.map(op => op.type === "add_item" ? op.fields.title : op.type)).toEqual(["coffee", "filters"]);
  expect((await snapshot(reloaded)).items.map(item => item.title).sort()).toEqual(["coffee", "filters"]);
});
