import { useState } from "react";
import type React from "react";
import { ulid } from "../data/logic.ts";
import { getStore } from "../data/index.ts";
import { LinkifiedNotes, PrimaryButton, SecondaryButton, Sheet } from "./shared.tsx";
import type { ItemFields, Snapshot } from "../types.ts";

export function PurchaseSheet({ purchaseId, itemTitle, onClose }: { purchaseId: string; itemTitle: string; onClose: () => void }): React.JSX.Element {
  const store = getStore();
  const [price, setPrice] = useState("");
  const [storeName, setStoreName] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(): Promise<void> {
    setBusy(true);
    const fields: { price?: string | null; store?: string | null } = {};
    if (price.trim()) fields.price = price.trim();
    if (storeName.trim()) fields.store = storeName.trim();
    if (Object.keys(fields).length > 0) {
      await store.enqueue({ op_id: ulid(), type: "add_purchase_details", purchase_id: purchaseId, ...fields });
    }
    setBusy(false);
    onClose();
  }

  return (
    <Sheet title={`Bought: ${itemTitle}`} onClose={onClose}>
      <div className="sheet-form">
        <div className="form-fields shell">
          <p className="hint">Add price and store if you have them. Ignoring this keeps the bare purchase.</p>
          <label className="field">
            Price
            <input
              data-testid="purchase-price"
              inputMode="decimal"
              value={price}
              onChange={event => setPrice(event.target.value)}
              placeholder="189,90"
            />
          </label>
          <label className="field">
            Store
            <input
              data-testid="purchase-store"
              value={storeName}
              onChange={event => setStoreName(event.target.value)}
              placeholder="Trendyol"
            />
          </label>
        </div>
        <div className="sheet-footer shell">
          <PrimaryButton onClick={() => void save()} disabled={busy} data-testid="purchase-save">
            Save details
          </PrimaryButton>
          <SecondaryButton onClick={onClose}>Skip</SecondaryButton>
        </div>
      </div>
    </Sheet>
  );
}

// Keep edits across snapshot replacements and follow the latest value for untouched fields.
function useDraft<T extends string>(value: T): [T, (next: T) => void] {
  const [draft, setDraft] = useState<T>();
  return [draft ?? value, next => setDraft(next === value ? undefined : next)];
}

function wholeNumber(input: string, max: number): number | undefined {
  const digits = input.trim();
  if (!/^\d+$/.test(digits)) return undefined;
  const value = Number(digits);
  return value >= 1 && value <= max ? value : undefined;
}

export function ItemSheet({ itemId, snapshot, onClose }: { itemId: string; snapshot: Snapshot; onClose: () => void }): React.JSX.Element {
  const store = getStore();
  const item = snapshot.items.find(entry => entry.id === itemId);
  const [title, setTitle] = useDraft(item?.title ?? "");
  const [quantity, setQuantity] = useDraft(String(item?.quantity ?? 1));
  const [notes, setNotes] = useDraft(item?.notes ?? "");
  const [targetPrice, setTargetPrice] = useDraft(item?.target_price ?? "");
  const [recurring, setRecurring] = useDraft(item?.recurring_days?.toString() ?? "");
  const [list, setList] = useDraft(item?.list ?? "shopping");
  const [busy, setBusy] = useState(false);
  const [showErrors, setShowErrors] = useState(false);

  if (!item) return <></>;
  const current = item;
  const purchases = snapshot.purchases.filter(p => p.item_id === current.id);
  const isShopping = list === "shopping";
  const qty = wholeNumber(quantity, 999);
  const days = isShopping && recurring.trim() ? wholeNumber(recurring, 730) : null;
  const invalidQuantity = showErrors && qty === undefined;
  const invalidDays = showErrors && days === undefined;

  async function save(): Promise<void> {
    if (qty === undefined || days === undefined) {
      setShowErrors(true);
      return;
    }
    setBusy(true);
    const fields: ItemFields = {};
    if (title.trim() && title.trim() !== current.title) fields.title = title.trim();
    if (qty !== current.quantity) fields.quantity = qty;
    if (notes !== current.notes) fields.notes = notes;
    const priceNow = targetPrice.trim() ? targetPrice.trim() : null;
    if (priceNow !== current.target_price) fields.target_price = priceNow;
    if (list !== current.list) fields.list = list;
    if (days !== current.recurring_days) fields.recurring_days = days;
    if (Object.keys(fields).length > 0) {
      await store.enqueue({ op_id: ulid(), type: "update_item", id: current.id, fields });
    }
    setBusy(false);
    onClose();
  }

  return (
    <Sheet title={item.title} onClose={onClose}>
      <div className="sheet-form">
        <div className="form-fields shell">
          <label className="field">
            Title
            <input value={title} onChange={event => setTitle(event.target.value)} />
          </label>
          <label className="field">
            Quantity
            <input
              inputMode="numeric"
              value={quantity}
              onChange={event => setQuantity(event.target.value)}
              aria-invalid={invalidQuantity}
              aria-describedby={invalidQuantity ? "quantity-error" : undefined}
            />
          </label>
          {invalidQuantity && (
            <p role="alert" className="error-text" id="quantity-error">Quantity must be a whole number from 1 to 999.</p>
          )}
          <label className="field">
            Notes
            <textarea value={notes} onChange={event => setNotes(event.target.value)} />
          </label>
          {notes && (
            <div className="field">
              <span className="hint">Preview</span>
              <LinkifiedNotes text={notes} />
            </div>
          )}
          <label className="field">
            Target price
            <input inputMode="decimal" value={targetPrice} onChange={event => setTargetPrice(event.target.value)} placeholder="1.299,90" />
          </label>
          {isShopping && (
            <label className="field">
              Recurring days
              <input
                inputMode="numeric"
                value={recurring}
                onChange={event => setRecurring(event.target.value)}
                placeholder="60"
                aria-invalid={invalidDays}
                aria-describedby={invalidDays ? "recurring-error" : undefined}
              />
            </label>
          )}
          {invalidDays && (
            <p role="alert" className="error-text" id="recurring-error">Recurring days must be a whole number from 1 to 730.</p>
          )}
          <fieldset>
            <legend>List</legend>
            <div className="segmented" role="group" aria-label="List">
              <button type="button" className="choice" aria-pressed={list === "shopping"} onClick={() => setList("shopping")}>Shopping</button>
              <button type="button" className="choice" aria-pressed={list === "wishlist"} onClick={() => setList("wishlist")}>Wishlist</button>
            </div>
          </fieldset>
          <fieldset>
            <legend>Purchase history</legend>
            {purchases.length === 0 ? (
              <p className="hint">No purchases yet.</p>
            ) : (
              purchases.map(purchase => (
                <div key={purchase.id} className="purchase-row">
                  <span className="num">{purchase.date} · {purchase.price ?? "—"}{purchase.store ? ` · ${purchase.store}` : ""}</span>
                  <button
                    type="button"
                    className="button small quiet"
                    data-testid="delete-purchase"
                    onClick={() => void store.enqueue({ op_id: ulid(), type: "delete_purchase", purchase_id: purchase.id })}
                  >
                    Delete
                  </button>
                </div>
              ))
            )}
          </fieldset>
        </div>
        <div className="sheet-footer shell">
          <PrimaryButton onClick={() => void save()} disabled={busy}>Save</PrimaryButton>
          <div className="actions">
            {item.status !== "open" && (
              <SecondaryButton onClick={() => { void store.enqueue({ op_id: ulid(), type: "reopen_item", id: item.id }); onClose(); }}>
                Reopen
              </SecondaryButton>
            )}
            <SecondaryButton onClick={() => { void store.enqueue({ op_id: ulid(), type: "archive_item", id: item.id }); onClose(); }}>
              Archive
            </SecondaryButton>
            <SecondaryButton onClick={() => { void store.enqueue({ op_id: ulid(), type: "remove_item", id: item.id }); onClose(); }}>
              Delete
            </SecondaryButton>
          </div>
        </div>
      </div>
    </Sheet>
  );
}
