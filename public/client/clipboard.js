/**
 * Plain text onto the clipboard, for the pages that copy it.
 *
 * Two places put text on the clipboard on a human's press: the board's copy presses and the git
 * graph's copy menus. They differ only in the words a refusal wears, so those words are the one
 * option and everything else is shared: the modern call where there is one, and the old selection
 * trick — a temporary box is selected and the browser is asked to copy the selection — where there
 * is not. A board reached over the network is not a secure context and has no modern call, so the
 * trick is the only way there; a page that has the modern call but is refused it stays refused,
 * because the trick is not a permission and must not be tried as one.
 *
 * The temporary box is invisible and off the page's flow, and the focus and selection the human had
 * before the trick are put back when they can be: the box would otherwise leave the keyboard and
 * the caret where the copy put them. Restoring never spoils a copy that already landed.
 */

/** The words a refused selection copy rejects with, worked out of the caller's options. */
function deniedWords(options) {
	if (typeof options === "string") return options;
	return options?.deniedMessage ?? "copy refused";
}

/**
 * The selection trick on its own, for a caller that has already decided the modern call is absent.
 * Answers `true` when the browser copies the selection, and throws the caller's refusal when it
 * does not or cannot. The temporary box is always taken off the page, and the prior focus and
 * selection are put back when they can be.
 */
export function selectCopy(text, options) {
	const deniedMessage = deniedWords(options);
	const doc = globalThis.document;
	if (!doc || typeof doc.createElement !== "function" || !doc.body || typeof doc.execCommand !== "function") throw new Error(deniedMessage);
	let active = null;
	try {
		active = doc.activeElement ?? null;
	} catch {
		active = null;
	}
	let hasSelection = false;
	let start = null;
	let end = null;
	let direction = undefined;
	try {
		hasSelection = Boolean(active && typeof active.selectionStart === "number" && typeof active.selectionEnd === "number");
		start = hasSelection ? active.selectionStart : null;
		end = hasSelection ? active.selectionEnd : null;
		direction = hasSelection && "selectionDirection" in active ? active.selectionDirection : undefined;
	} catch {
		// An input that will not say where its caret is is left as it is.
		hasSelection = false;
		start = null;
		end = null;
		direction = undefined;
	}
	let savedRange = null;
	try {
		const selection = typeof doc.getSelection === "function" ? doc.getSelection() : typeof globalThis.getSelection === "function" ? globalThis.getSelection() : null;
		if (selection && typeof selection.getRangeAt === "function" && selection.rangeCount > 0) {
			const range = selection.getRangeAt(0);
			if (range && typeof range.cloneRange === "function") savedRange = range.cloneRange();
		}
	} catch {
		savedRange = null;
	}
	const box = doc.createElement("textarea");
	box.value = text;
	box.readOnly = true;
	if (box.style) {
		box.style.position = "fixed";
		box.style.left = "-9999px";
		box.style.top = "0";
		box.style.opacity = "0";
	}
	doc.body.appendChild(box);
	let copied = false;
	try {
		box.select();
		copied = doc.execCommand("copy");
	} finally {
		try {
			box.remove();
		} catch {
			// The box is temporary: a page that will not take it off is left as it is, not failed for it.
		}
		try {
			if (active && active !== box && typeof active.focus === "function" && active.isConnected !== false) {
				active.focus({ preventScroll: true });
				if (hasSelection) {
					if (typeof active.setSelectionRange === "function") active.setSelectionRange(start, end, direction);
					else {
						active.selectionStart = start;
						active.selectionEnd = end;
						if (direction !== undefined && "selectionDirection" in active) active.selectionDirection = direction;
					}
				}
			}
		} catch {
			// Restoring is a courtesy: a copy that landed is not un-landed because the caret could not go back.
		}
		try {
			if (savedRange) {
				const selection = typeof doc.getSelection === "function" ? doc.getSelection() : typeof globalThis.getSelection === "function" ? globalThis.getSelection() : null;
				if (selection && typeof selection.removeAllRanges === "function" && typeof selection.addRange === "function") {
					selection.removeAllRanges();
					selection.addRange(savedRange);
				}
			}
		} catch {
			// The same courtesy for a selection outside any field.
		}
	}
	if (!copied) throw new Error(deniedMessage);
	return true;
}

/**
 * Text onto the clipboard. The modern call answers first where there is one, and a refusal from it
 * is left as the refusal; the selection trick stands in only where the modern call is absent.
 */
export async function copyText(text, options) {
	const clipboard = globalThis.navigator?.clipboard;
	if (typeof clipboard?.writeText === "function") return clipboard.writeText(text);
	selectCopy(text, options);
}
