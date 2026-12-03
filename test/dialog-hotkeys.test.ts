import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The served JavaScript module has no Node type declarations.
import { setConfirmationHotkeys } from "../public/client/dialog-hotkeys.js";

class ElementStub extends EventTarget {
  isConnected = true;
  isContentEditable = false;
  inactive = false;
  disabled = false;
  typing = false;
  clicks = 0;
  dialog: ElementStub;
  ownerDocument = { defaultView: new EventTarget() };

  constructor(dialog?: ElementStub) {
    super();
    this.dialog = dialog ?? this;
  }
  closest(selector: string) {
    if (selector.startsWith("[hidden]")) return this.inactive ? this : null;
    if (selector.startsWith("dialog,")) return this.dialog;
    throw new Error(`Unexpected closest selector: ${selector}`);
  }
  matches(selector: string) {
    if (selector.startsWith(":disabled")) return this.disabled;
    if (selector.startsWith("textarea")) return this.typing;
    throw new Error(`Unexpected matches selector: ${selector}`);
  }
  contains(node: ElementStub) { return node.dialog === this; }
  click() { this.clicks++; }
}

function fixture() {
  const dialog = new ElementStub();
  const confirm = new ElementStub(dialog);
  const cancel = new ElementStub(dialog);
  setConfirmationHotkeys(dialog, { confirm, cancel });
  function press(key: string, options: Record<string, boolean | number | undefined> = {}, target = cancel) {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key, ...options });
    Object.defineProperties(event, {
      target: { value: target },
      composedPath: { value: () => [target, dialog] },
    });
    dialog.dispatchEvent(event);
    return event;
  }
  return { dialog, confirm, cancel, press };
}

test("Y/N use the registered buttons and consume the key inside the dialog", () => {
  const { confirm, cancel, press } = fixture();
  assert.equal(press("y").defaultPrevented, true);
  assert.equal(press("N").defaultPrevented, true);
  assert.equal(confirm.clicks, 1);
  assert.equal(cancel.clicks, 1);
  assert.equal(press("Enter").defaultPrevented, false);
});

test("a disabled confirm and held keys cannot trigger actions or leak to board shortcuts", () => {
  const { confirm, cancel, press } = fixture();
  confirm.disabled = true;
  assert.equal(press("y").defaultPrevented, true);
  assert.equal(press("n", { repeat: true }).defaultPrevented, true);
  assert.equal(confirm.clicks, 0);
  assert.equal(cancel.clicks, 0);
  press("n");
  assert.equal(cancel.clicks, 1);
});

test("focus in another dialog, typing, composition and modified keys keep their own keys", () => {
  const { dialog, confirm, press } = fixture();
  const text = new ElementStub(dialog);
  text.typing = true;
  const editable = new ElementStub(dialog);
  editable.isContentEditable = true;
  for (const target of [text, editable, new ElementStub()]) {
    assert.equal(press("y", {}, target).defaultPrevented, false);
  }
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }]) {
    assert.equal(press("y", options).defaultPrevented, false);
  }
  assert.equal(confirm.clicks, 0);
});

test("repeats stay consumed after a dialog closes until the original key is released", () => {
  const { dialog, cancel, press } = fixture();
  press("n");
  assert.equal(cancel.clicks, 1);
  dialog.inactive = true;
  const inputKey = (type: string, key: string, repeat = false) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { key, repeat });
    return dialog.ownerDocument.defaultView.dispatchEvent(event);
  };
  assert.equal(inputKey("keydown", "n", true), false);
  assert.equal(inputKey("keydown", "y", true), true);
  inputKey("keyup", "n");
  assert.equal(inputKey("keydown", "n", true), true);
});

test("a reused dialog uses only its current buttons and can drop its shortcuts", () => {
  const { dialog, confirm, cancel, press } = fixture();
  const next = new ElementStub(dialog);
  setConfirmationHotkeys(dialog, { confirm: next, cancel });
  press("y");
  assert.equal(next.clicks, 1);
  assert.equal(confirm.clicks, 0);
  dialog.inactive = true;
  assert.equal(press("y").defaultPrevented, false);
  dialog.inactive = false;
  setConfirmationHotkeys(dialog, null);
  assert.equal(press("y").defaultPrevented, false);
  assert.equal(next.clicks, 1);
});
