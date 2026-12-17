/** Shared settings paths and write templates. Fetching and rendering belong to the caller. */

/**
 * The dotted path of a group under its parent. A top group (an empty parent)
 * is its own id; every level below appends one dot and its own id.
 */
export function groupPath(parentPath, id) {
	return parentPath ? `${parentPath}.${id}` : id;
}

/**
 * The body a field's own `write` mapping asks for. `@value` stands for the
 * control's value as it is, `@head` and `@rest` for the provider and model of an
 * assignment or the halves either side of `field.split` at its first separator.
 * Nothing here knows which route a field names.
 */
export function settingsWriteBody(field, value) {
	const assignment = field.pick === "model" && value && typeof value === "object" ? value : null;
	const split = field.split ?? "/";
	const text = assignment ? "" : String(value ?? "");
	const at = text.indexOf(split);
	const head = assignment?.provider ?? (at < 0 ? text : text.slice(0, at));
	const rest = assignment?.model ?? (at < 0 ? "" : text.slice(at + split.length));
	const body = {};
	for (const [key, slot] of Object.entries(field.write?.body ?? {})) {
		// The template declares whether this is a runtime write or the Pi-only helper assignment.
		body[key] = key === "harness" && assignment ? assignment.harness
			: slot === "@value" ? value : slot === "@head" ? head : slot === "@rest" ? rest : slot;
	}
	return body;
}
