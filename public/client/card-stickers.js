import { mountItemWheel } from "./mobile/item-wheel.js";

// The IDs are the saved values accepted by server/card-stickers.ts.
const kinds = [
  ["test", "Manual test", '<path d="M5 4h14v16H5z M8 12l2.5 2.5 5-5"/>'],
  ["merge", "Merge", '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M6 17V7m12 0c0 7-12 3-12 10"/>'],
  ["later", "Revisit later", '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'],
  ["review", "Needs review", '<path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2"/>'],
  ["star", "Important", '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z"/>'],
  ["blocked", "Unblock", '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 7-2"/>'],
  ["discuss", "Discuss", '<path d="M4 5h16v11H9l-5 4z M8 9h8 M8 12h6"/>'],
  ["docs", "Document", '<path d="M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6 M9 16h6"/>'],
].map(([id, label, path]) => ({ id, label, glyph: `<svg class="card-sticker-glyph" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>` }));
const byKind = new Map(kinds.map(kind => [kind.id, kind]));
const controls = "button, a, input, textarea, select, [contenteditable=true], .short-id";

export function mountCardStickers({ root, stickersFor, save, notify, onOpen }) {
  const headers = new WeakMap();
  const pending = new Map();
  function selected(id) {
    const stickers = new Set(stickersFor(id) ?? []);
    for (const [kind, { enabled }] of pending.get(id) ?? []) {
      if (enabled) stickers.add(kind);
      else stickers.delete(kind);
    }
    return stickers;
  }
  const wheel = mountItemWheel({
    root, notify, onOpen, doneLabel: "Done", radius: 116,
    allowHold: event => !event.target.closest(controls) && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey),
    actionsFor(head) {
      const entry = headers.get(head);
      if (!entry || !stickersFor(entry.id)) return [];
      return kinds.map(({ id: kind, label, glyph }) => ({
        label, glyph, pressed: () => selected(entry.id).has(kind), run: () => toggle(entry, kind),
      }));
    },
  });

  async function toggle(entry, kind) {
    const { id } = entry;
    const enabled = !selected(id).has(kind);
    const changes = pending.get(id) ?? new Map();
    const previous = changes.get(kind)?.request ?? Promise.resolve();
    // Serialize writes to one sticker. Independent choices never replace one another's values.
    const request = previous.catch(() => {}).then(() => save(id, kind, enabled));
    changes.set(kind, { enabled, request });
    pending.set(id, changes);
    paint(entry);
    try {
      await request;
    } finally {
      if (changes.get(kind)?.request === request) changes.delete(kind);
      if (!changes.size) pending.delete(id);
      paint(entry);
    }
  }

  function paint(entry) {
    const { id, strip, head } = entry;
    const ids = [...selected(id)].filter(kind => byKind.has(kind));
    if (strip.dataset.stickers !== ids.join(" ")) {
      strip.dataset.stickers = ids.join(" ");
      const buttons = new Map(Array.from(strip.children, button => [button.dataset.kind, button]));
      strip.replaceChildren(...ids.map(kind => {
        if (buttons.has(kind)) return buttons.get(kind);
        const { label, glyph } = byKind.get(kind);
        const button = root.ownerDocument.createElement("button");
        button.type = "button";
        button.className = "card-sticker";
        button.dataset.kind = kind;
        button.title = label;
        button.setAttribute("aria-label", `Edit stickers: ${label}`);
        button.innerHTML = glyph;
        const caption = root.ownerDocument.createElement("span");
        caption.className = "card-sticker-label";
        caption.textContent = label;
        button.append(caption);
        button.addEventListener("click", () => wheel.openFor(head, button));
        return button;
      }));
    }
    wheel.refresh();
  }

  return {
    bind(id, head, strip) {
      const entry = { id, head, strip };
      headers.set(head, entry);
      head.tabIndex = 0;
      head.dataset.itemWheel = id;
      head.classList.add("card-sticker-handle");
      head.addEventListener("keydown", event => {
        if (event.target !== head || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        event.stopPropagation();
        wheel.openFor(head);
      });
      paint(entry);
    },
    paint(head) {
      const entry = headers.get(head);
      if (entry) paint(entry);
    },
    dismiss: wheel.dismiss,
    dismissFor: wheel.dismissFor,
    destroy: wheel.destroy,
  };
}
