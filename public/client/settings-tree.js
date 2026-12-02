/**
 * The settings tree, for the two pages that draw it.
 *
 * Two places draw the daemon's settings document as a tree: the board's config
 * panel and the crossroads shelf's settings page. They differ in everything
 * around the tree — the board's recursion, render and collapse default, and the
 * shelf's walk, drafts and save feedback — so those stay with the caller. What
 * they did identically is two flat things: the dotted path a nested group is
 * remembered by, and the request body a field's own `write` template asks for.
 * Both live here, so the join and the template cannot drift apart.
 *
 * The path is one dot per level, top first: a top group is its own id, and
 * each child under it appends one dot and its own id. The body splits the
 * control's value at the first separator only, so a model id that holds
 * slashes of its own keeps its tail in `@rest`; any other template string is
 * a literal the daemon expects. Neither helper knows a route, a method, a
 * credential or a label.
 */

/**
 * The dotted path of a group under its parent. A top group (an empty parent)
 * is its own id; every level below appends one dot and its own id.
 */
export function groupPath(parentPath, id) {
	return parentPath ? `${parentPath}.${id}` : id;
}

/**
 * The body a field's own `write` mapping asks for. `@value` stands for the
 * control's value as it is, `@head` and `@rest` for the halves either side of
 * `field.split` at its first separator, and any other string is a literal the
 * daemon expects. Nothing here knows which route a field names.
 */
export function settingsWriteBody(field, value) {
	const split = field.split ?? "/";
	const text = String(value ?? "");
	const at = text.indexOf(split);
	const head = at < 0 ? text : text.slice(0, at);
	const rest = at < 0 ? "" : text.slice(at + split.length);
	const body = {};
	for (const [key, slot] of Object.entries(field.write?.body ?? {})) {
		body[key] = slot === "@value" ? value : slot === "@head" ? head : slot === "@rest" ? rest : slot;
	}
	return body;
}
