// Kept separate so the actual dialog behavior can be tested without the live app.
//
// B14: a hung DELETE request must not trap the DM in this modal — Escape and
// Cancel are blocked only briefly (DEADLINE_MS), just long enough to protect
// against the double-submit races this dialog also guards against; past
// that, the DM can close the dialog and keep working even though the
// request may still be in flight. Closing early never claims the delete was
// canceled — completion (success or failure) is still reconciled against
// the session list whenever the request actually settles, dialog open or not.
function setupSessionDelete({ dialog, input, confirm, cancel, label, error, remove, onDeleted, deadlineMs = 8000 }) {
  let target = null;
  let busy = false;
  const update = () => { confirm.disabled = busy || input.value !== 'delete'; };
  input.addEventListener('input', update);
  cancel.onclick = () => { if (!cancel.disabled) dialog.close(); };
  dialog.addEventListener('cancel', event => { if (cancel.disabled) event.preventDefault(); });
  confirm.onclick = async () => {
    if (!target || busy || input.value !== 'delete') return;
    busy = true;
    cancel.disabled = true;
    update();
    error.textContent = '';
    const deletingTarget = target;
    let deadlineHit = false;
    const deadlineTimer = setTimeout(() => {
      deadlineHit = true;
      cancel.disabled = false;
      error.textContent = 'Still deleting… you can close this and keep working; the list will update once it finishes.';
    }, deadlineMs);
    try {
      await remove(deletingTarget);
    } catch (err) {
      clearTimeout(deadlineTimer);
      busy = false;
      cancel.disabled = false;
      if (dialog.open) {
        error.textContent = err.message || 'Could not delete the session. Please retry.';
        update();
      } else {
        // The DM already closed the dialog past the deadline — reconcile
        // silently instead of resurrecting an error dialog for an action
        // they've moved on from.
        await onDeleted(null);
      }
      return;
    }
    clearTimeout(deadlineTimer);
    busy = false;
    if (dialog.open) {
      target = null;
      cancel.disabled = false;
      dialog.close();
    }
    void deadlineHit;
    await onDeleted(deletingTarget);
  };
  return session => {
    if (busy) return;
    target = { ...session };
    input.value = '';
    error.textContent = '';
    label.textContent = session.name || session.id;
    cancel.disabled = false;
    update();
    dialog.showModal();
    input.focus();
  };
}
