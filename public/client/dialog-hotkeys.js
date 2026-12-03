const actionsByDialog = new WeakMap();
const dialogSelector = 'dialog, [role="dialog"], [role="alertdialog"]';
const inactive = '[hidden], [inert], dialog:not([open])';
const typing = 'textarea, select, [role="textbox"], input:not([type="checkbox"], [type="radio"], [type="button"], [type="reset"], [type="submit"])';

/** Register the two buttons of a cancel-default dialog. Pass null when reusing it for a different kind of dialog. */
export function setConfirmationHotkeys(dialog, actions) {
  if (actions) {
    actionsByDialog.set(dialog, actions);
    // Adding the same listener again is a no-op, even when the buttons are rebuilt.
    dialog.addEventListener("keydown", onConfirmationKey);
  } else {
    actionsByDialog.delete(dialog);
    dialog.removeEventListener("keydown", onConfirmationKey);
  }
}

function onConfirmationKey(event) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const key = event.key.toLowerCase();
  if (key !== "y" && key !== "n") return;
  const dialog = event.currentTarget;
  if (!dialog.isConnected || dialog.closest(inactive) || event.target.closest?.(dialogSelector) !== dialog) return;
  // Checkboxes and radio buttons do not consume letters. A text field or select keeps them.
  if (event.composedPath().some((node) => node.isContentEditable || node.matches?.(typing))) return;
  const { confirm, cancel } = actionsByDialog.get(dialog);
  const button = key === "y" ? confirm : cancel;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat && dialog.contains(button) && !button.closest(inactive) && !button.matches(':disabled, [aria-disabled="true"]')) button.click();
}
