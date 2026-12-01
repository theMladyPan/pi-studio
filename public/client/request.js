/**
 * A checked response, for the board's ordinary JSON requests.
 *
 * Many board calls read the same way: fetch, and when the daemon refuses the
 * request, throw its words trimmed to one short line so the caller's footer or
 * hint says why. The cut — 80 characters, falling back to the status text when
 * the body says nothing — is the one behaviour this module owns. Everything
 * else stays with the caller: the URL, the credentials, and the reading of a
 * good answer. A reply that is not a refusal is handed back untouched, body
 * unread, so a stream or a binary body is still there for the caller; a
 * refusal's body is read once, here, because nothing reads it after the throw.
 *
 * Only the calls that throw this way belong here. A refusal that is spoken in
 * the footer instead of thrown, one cut to a different length, or one read
 * back as text before the check are different answers and stay inline.
 */

/**
 * The response, or the daemon's refusal as an error.
 *
 * A good reply answers as the same response it was given, with its body still
 * unread. A refusal throws `Error` with the first 80 characters of its body,
 * or the status text when the body is empty — the same words the inline check
 * threw before this was shared.
 */
export async function checkResponse(response) {
	if (response.ok) return response;
	throw new Error((await response.text()).slice(0, 80) || response.statusText);
}
