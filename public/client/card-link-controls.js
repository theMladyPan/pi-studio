const MAX_LINK_LABEL = 120;

export function createCardLinkControls({ world, boardPoint, updatePreview, writeLink, cardTitle, onError }) {
  const editor = document.createElement("dialog");
  editor.className = "card-link-editor";
  editor.setAttribute("aria-labelledby", "card-link-editor-title");
  editor.innerHTML = `
    <form>
      <h2 id="card-link-editor-title">Link details</h2>
      <p class="card-link-endpoints"></p>
      <label>Label (optional)<input class="studio-control studio-focus" type="text" maxlength="${MAX_LINK_LABEL}"></label>
      <div class="card-link-actions">
        <button class="studio-control studio-focus" type="button" value="remove">Remove link</button>
        <button class="studio-control studio-focus" type="button" value="cancel">Cancel</button>
        <button class="studio-control studio-focus" type="submit">Save</button>
      </div>
      <p class="card-link-error" role="status" hidden></p>
    </form>`;
  document.body.append(editor);
  const form = editor.querySelector("form");
  const input = form.querySelector("input");
  const errorLine = form.querySelector(".card-link-error");
  const buttons = [...form.querySelectorAll("button")];
  const [remove, cancel] = buttons;
  let editing = null;
  let drag = null;
  // Use the active pointer, so a mouse can reveal the dot on a hybrid device but a tap cannot.
  let hover = false;
  function updateHover(event) {
    const next = event.pointerType === "mouse" || event.pointerType === "pen";
    if (next === hover) return;
    hover = next;
    world.classList.toggle("card-link-hover", hover);
  }
  world.addEventListener("pointermove", updateHover, { passive: true });
  world.addEventListener("pointerdown", updateHover, { capture: true, passive: true });

  function open(link) {
    if (editor.open) return;
    editing = link;
    editor.querySelector(".card-link-endpoints").textContent = `${cardTitle(link.from)} → ${cardTitle(link.to)}`;
    input.value = link.label;
    errorLine.hidden = true;
    editor.showModal();
    input.select();
  }

  async function save(label) {
    if (!editing) return;
    const link = editing;
    for (const button of buttons) button.disabled = true;
    try {
      await writeLink({ from: link.from, to: link.to, label });
      if (editing === link) editor.close();
    } catch (error) {
      if (editing === link) {
        errorLine.textContent = error.message;
        errorLine.hidden = false;
      }
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void save(input.value);
  });
  remove.addEventListener("click", () => void save(null));
  cancel.addEventListener("click", () => editor.close());
  editor.addEventListener("close", () => { if (!editor.open) editing = null; });
  // The disabled Save button can leave focus on the page body while the dialog is still open.
  // Block those keys before they reach the board, without preventing native Escape or Tab.
  window.addEventListener("keydown", (event) => {
    if (editor.open && !event.composedPath().includes(editor)) event.stopPropagation();
  }, true);
  editor.addEventListener("keydown", (event) => event.stopPropagation());

  function stopDrag() {
    if (!drag) return;
    const { card, target, port, pointerId, events } = drag;
    drag = null;
    events.abort();
    world.classList.remove("card-link-dragging");
    target?.classList.remove("card-link-target");
    card.classList.remove("card-link-source");
    if (port.hasPointerCapture(pointerId)) port.releasePointerCapture(pointerId);
    updatePreview(null);
  }

  function begin(event, card, port) {
    if (drag || event.button !== 0 || !event.isPrimary || event.pointerType === "touch" || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    const { pointerId, clientX, clientY } = event;
    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    drag = { card, port, pointerId, events, target: null, moved: false };
    world.classList.add("card-link-dragging");
    port.setPointerCapture(pointerId);

    const targetAt = (e) => {
      const target = document.elementFromPoint(e.clientX, e.clientY)?.closest(".card");
      return target !== card && target?.parentElement === world ? target : null;
    };
    window.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pointerId) return;
      if (!e.buttons || !card.isConnected) return stopDrag();
      if (!drag.moved && Math.hypot(e.clientX - clientX, e.clientY - clientY) < 4) return;
      drag.moved = true;
      card.classList.add("card-link-source");
      drag.target?.classList.remove("card-link-target");
      drag.target = targetAt(e);
      drag.target?.classList.add("card-link-target");
      updatePreview({ card, target: drag.target, point: boardPoint(e) });
    }, options);
    window.addEventListener("pointerup", (e) => {
      if (e.pointerId !== pointerId) return;
      const target = drag.moved && card.isConnected ? targetAt(e) : null;
      stopDrag();
      if (target) {
        // Releasing over a card creates the link, never a click on its underlying controls.
        e.preventDefault();
        e.stopPropagation();
        void writeLink({ from: card.dataset.id, to: target.dataset.id }).catch(onError);
      }
    }, options);
    window.addEventListener("pointercancel", (e) => { if (e.pointerId === pointerId) stopDrag(); }, options);
    window.addEventListener("blur", stopDrag, options);
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      stopDrag();
    }, options);
    port.addEventListener("lostpointercapture", stopDrag, options);
  }

  function addPort(card) {
    const port = document.createElement("button");
    port.type = "button";
    port.tabIndex = -1;
    port.className = "card-link-port";
    port.title = "Drag to link to another card";
    port.addEventListener("pointerdown", (event) => begin(event, card, port));
    port.addEventListener("click", (event) => event.stopPropagation());
    card.append(port);
  }

  function closeFor(id) {
    if (!id || drag?.card.dataset.id === id || drag?.target?.dataset.id === id) stopDrag();
    if (!id || editing?.from === id || editing?.to === id) {
      if (editor.open) editor.close();
    }
  }

  return { addPort, open, closeFor };
}
