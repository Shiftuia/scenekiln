import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

test("session delete dialog requires exact typed confirmation, cancels, prevents double submission, and permits retry", async () => {
  const script = await readFile("public/control/session-delete.js", "utf8");
  function element() {
    return {
      value: "", textContent: "", disabled: false, open: false,
      onclick: async () => {},
      handlers: {} as Record<string, (event?: unknown) => void>,
      addEventListener(name: string, fn: (event?: unknown) => void) { this.handlers[name] = fn; },
      showModal() { this.open = true; }, close() { this.open = false; }, focus() {},
    };
  }
  const dialog = element(), input = element(), confirm = element(), cancel = element(), label = element(), error = element();
  let calls = 0, deleted = 0, fail = false;
  let release: () => void = () => {};
  const setup = runInNewContext(script + "\nsetupSessionDelete", { setTimeout, clearTimeout });
  const open = setup({
    dialog, input, confirm, cancel, label, error,
    remove: async () => { calls++; if (fail) throw new Error("busy"); await new Promise<void>(resolve => { release = resolve; }); },
    onDeleted: async () => { deleted++; },
    deadlineMs: 100000,
  });
  open({ id: "one", campaignId: "campaign", name: "<unsafe>" });
  assert.equal(calls, 0);
  assert.equal(dialog.open, true);
  assert.equal(label.textContent, "<unsafe>");
  for (const value of ["", "del", " delete", "delete ", "anything"]) {
    input.value = value;
    input.handlers.input();
    assert.equal(confirm.disabled, true);
    await confirm.onclick();
    assert.equal(calls, 0);
  }
  await cancel.onclick();
  assert.equal(dialog.open, false);
  open({ id: "two" });
  assert.equal(input.value, "");
  input.value = "DELETE";
  input.handlers.input();
  assert.equal(confirm.disabled, true);
  await confirm.onclick();
  assert.equal(calls, 0);
  input.value = "delete";
  input.handlers.input();
  assert.equal(confirm.disabled, false);
  const pending = confirm.onclick();
  await confirm.onclick();
  assert.equal(calls, 1);
  assert.equal(cancel.disabled, true);
  release();
  await pending;
  assert.equal(deleted, 1);
  assert.equal(dialog.open, false);
  open({ id: "three" });
  assert.equal(confirm.disabled, true);
  input.value = "delete";
  input.handlers.input();
  fail = true;
  await confirm.onclick();
  assert.equal(error.textContent, "busy");
  assert.equal(dialog.open, true);
  assert.equal(confirm.disabled, false);
  fail = false;
  const retry = confirm.onclick();
  release();
  await retry;
  assert.equal(deleted, 2);
});

test("B14: a stalled delete request past the deadline lets the DM close the dialog without claiming cancellation, then reconciles once it settles", async () => {
  const script = await readFile("public/control/session-delete.js", "utf8");
  function element() {
    return {
      value: "", textContent: "", disabled: false, open: false,
      onclick: async () => {},
      handlers: {} as Record<string, (event?: unknown) => void>,
      addEventListener(name: string, fn: (event?: unknown) => void) { this.handlers[name] = fn; },
      showModal() { this.open = true; }, close() { this.open = false; }, focus() {},
    };
  }
  const dialog = element(), input = element(), confirm = element(), cancel = element(), label = element(), error = element();
  let release: () => void = () => {};
  let reconciledWith: unknown = "unset";
  const setup = runInNewContext(script + "\nsetupSessionDelete", { setTimeout, clearTimeout });
  const open = setup({
    dialog, input, confirm, cancel, label, error,
    remove: async () => { await new Promise<void>(resolve => { release = resolve; }); },
    onDeleted: async (deleted: unknown) => { reconciledWith = deleted; },
    deadlineMs: 20,
  });
  open({ id: "stalled" });
  input.value = "delete";
  input.handlers.input();
  const pending = confirm.onclick();
  assert.equal(cancel.disabled, true, "cancel/escape are briefly blocked to protect against a double-submit race");

  // Wait past the deadline — the DM must be able to close/cancel now, and the
  // dialog must not claim the delete was actually canceled.
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(cancel.disabled, false, "past the deadline the DM must be able to close the dialog");
  assert.match(error.textContent, /still deleting/i);

  await cancel.onclick();
  assert.equal(dialog.open, false, "the DM can close the dialog while the request is still in flight");

  // The request finally succeeds after the dialog was already closed —
  // completion must still be reconciled (session list refreshed), not swallowed.
  release();
  await pending;
  assert.equal(JSON.stringify(reconciledWith), JSON.stringify({ id: "stalled" }), "a late success after the dialog closed must still reconcile the session list");
});

