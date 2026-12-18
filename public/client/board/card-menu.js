import { uiHeight, uiRect, uiWidth } from "../ui-coordinates.js";

/**
 * Shared overflow menu (`#cardMenu`) for secondary card actions on desktop canvas cards.
 * Triggers hidden action buttons inside `.card > .head > .card-actions-store` so keyboard
 * shortcuts and selector contracts keep one source of truth.
 */
export function createCardMenu({ menuEl, onWillOpen }) {
  let activeCardId = "";
  let activeAnchor = null;

  const focusableItems = () =>
    [...menuEl.querySelectorAll("button")].filter((btn) => !btn.disabled && !btn.hidden);

  function close({ restoreFocus = false } = {}) {
    if (menuEl.hidden) return false;
    const heldFocus = menuEl.contains(document.activeElement);
    menuEl.hidden = true;
    menuEl.replaceChildren();
    if (activeAnchor) {
      activeAnchor.setAttribute("aria-expanded", "false");
    }
    const anchor = activeAnchor;
    activeCardId = "";
    activeAnchor = null;
    if (restoreFocus && heldFocus && anchor?.isConnected) anchor.focus();
    return true;
  }

  function place(anchor) {
    const rect = uiRect(anchor);
    const width = menuEl.offsetWidth || 196;
    const height = menuEl.offsetHeight || 220;
    const viewW = uiWidth();
    const viewH = uiHeight();
    const left = Math.max(12, Math.min(rect.right - width, viewW - width - 12));
    const preferBelow = rect.bottom + 6 + height <= viewH - 12;
    const top = preferBelow ? rect.bottom + 6 : Math.max(12, rect.top - height - 6);
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
  }

  function makeItem({ label, glyph, shortcut = "", danger = false, active = false, title = "", onClick }) {
    const item = document.createElement("button");
    item.type = "button";
    item.setAttribute("role", "menuitem");
    if (danger) item.classList.add("danger");
    if (active) item.classList.add("on");
    if (title) item.title = title;

    const lead = document.createElement("span");
    lead.className = "cm-lead";
    if (glyph) {
      const icon = document.createElement("span");
      icon.className = "cm-glyph";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = glyph;
      lead.append(icon);
    }
    const text = document.createElement("span");
    text.textContent = label;
    lead.append(text);
    item.append(lead);

    if (shortcut) {
      const key = document.createElement("span");
      key.className = "hm-key";
      key.textContent = shortcut;
      item.append(key);
    }

    item.addEventListener("click", (event) => {
      event.stopPropagation();
      close();
      onClick();
    });
    return item;
  }

  function openFor(entry, anchorEl) {
    if (!entry || !anchorEl) return;
    if (!menuEl.hidden && activeCardId === entry.id) {
      close({ restoreFocus: true });
      return;
    }
    onWillOpen?.();
    close();

    const head = entry.head;
    const kind = entry.data.type;
    const replyBtn = head.querySelector(".reply");
    const editBtn = head.querySelector(".edit");
    const pinBtn = head.querySelector(".pin");
    const dupBtn = head.querySelector(".duplicate");
    const dlBtn = head.querySelector(".download-note");
    const shortIdBtn = head.querySelector(".short-id");
    const trashBtn = head.querySelector(".trash");

    const items = [];
    if (replyBtn) {
      items.push(
        makeItem({
          label: "Ask follow-up",
          glyph: "↩",
          shortcut: "r",
          onClick: () => replyBtn.click(),
        }),
      );
    }
    if (editBtn) {
      items.push(
        makeItem({
          label: entry.editing ? "Finish editing" : "Edit note",
          glyph: "✎",
          shortcut: "e",
          onClick: () => editBtn.click(),
        }),
      );
    }
    if (pinBtn && kind !== "sticky") {
      const pinned = entry.card.classList.contains("pinned");
      items.push(
        makeItem({
          label: pinned ? "Unpin card" : "Pin card",
          glyph: "⌖",
          active: pinned,
          onClick: () => pinBtn.click(),
        }),
      );
    }
    if (dupBtn) {
      items.push(
        makeItem({
          label: "Duplicate card",
          glyph: "⧉",
          onClick: () => dupBtn.click(),
        }),
      );
    }
    if (dlBtn) {
      items.push(
        makeItem({
          label: "Download (.md & .pdf)",
          glyph: "↓",
          onClick: () => dlBtn.click(),
        }),
      );
    }
    if (shortIdBtn) {
      items.push(
        makeItem({
          label: `Copy thread ID (${String(entry.id).slice(0, 8)})`,
          glyph: "#",
          title: String(entry.id),
          onClick: () => shortIdBtn.click(),
        }),
      );
    }
    if (trashBtn) {
      const sep = document.createElement("div");
      sep.className = "cm-sep";
      sep.setAttribute("role", "separator");
      items.push(sep);
      items.push(
        makeItem({
          label: "Remove thread…",
          glyph: "🗑",
          danger: true,
          onClick: () => trashBtn.click(),
        }),
      );
    }

    if (!items.length) return;
    menuEl.replaceChildren(...items);
    menuEl.hidden = false;
    activeCardId = entry.id;
    activeAnchor = anchorEl;
    activeAnchor.setAttribute("aria-expanded", "true");
    place(anchorEl);
    focusableItems()[0]?.focus();
  }

  menuEl.addEventListener("keydown", (event) => {
    const items = focusableItems();
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      items[(idx + step + items.length) % items.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1].focus();
    } else if (event.key === "Tab") {
      close();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close({ restoreFocus: true });
    }
  });

  return {
    openFor,
    close,
    closeFor(cardId) {
      if (activeCardId === cardId) close();
    },
    isOpen: () => !menuEl.hidden,
  };
}
