/** Board tool definitions shared by the Pi extension and the HTTP MCP adapter. */
const OPTIONAL = Symbol("optional");
const schema = {
	string: (options) => ({ type: "string", ...options }),
	boolean: (options) => ({ type: "boolean", ...options }),
	number: (options) => ({ type: "number", ...options }),
	integer: (options) => ({ type: "integer", ...options }),
	literal: (value, options) => ({ type: typeof value, const: value, ...options }),
	union: (anyOf, options) => ({ anyOf, ...options }),
	array: (items, options) => ({ type: "array", items, ...options }),
	optional: (property) => ({ ...property, [OPTIONAL]: true }),
	object(properties, options) {
		const required = Object.keys(properties).filter((key) => !properties[key][OPTIONAL]);
		return {
			type: "object",
			properties: Object.fromEntries(Object.entries(properties).map(([key, { [OPTIONAL]: optional, ...property }]) => [key, property])),
			...(required.length ? { required } : {}),
			...options,
		};
	},
};

/** The words for a switch a board has turned off, so the sentence names what it costs. */
const OFF_WORDS = {
	showCodeFragments: "code fragments",
	showMathFormulas: "math formulas",
	showCharts: "charts and tables of numbers",
	showReferences: "references",
};

/** How often this board wants a card, one line, or nothing when the board is on the board's default. */
const WHEN = {
	quiet: "This board is on quiet: write a card only when the human asked for one in so many words.",
	normal: "This board is on normal: use cards for artifacts worth revisiting or keeping visible; answer in the thread.",
};

/** The two sentences a card tool carries under this board's settings. */
function cardRules({ verbosity = "", off: disabled = [] } = {}) {
	const off = disabled.map((key) => Object.hasOwn(OFF_WORDS, key) ? OFF_WORDS[key] : "").filter(Boolean);
	const said = [Object.hasOwn(WHEN, verbosity) ? WHEN[verbosity] : "", off.length ? `Off for this board, say it in words instead: ${off.join(", ")}. A human asking for one of those by name outranks this.` : ""];
	return said.filter(Boolean).join(" ");
}

/** A timestamp as the reader walks it: seconds under a minute, then minutes. */
function ageOf(at) {
	const seconds = Math.max(0, Math.round((Date.now() - Number(at ?? Date.now())) / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

const noteTool = {
	name: "board_note",
	label: "Board note",
	description:
		"Put a note on the user's board. Use it for artifacts worth revisiting or keeping visible: a chart, a note, reusable commands, a todo list, a flowchart, a reminder, or instructions. One-shot answers belong in the thread. Give the card a meaningful title and enough context to stand alone or a clear relation to the conversation or another card. Write the artifact itself, without wording about your reply. One card holds one kind of thing: a chart and the todo for it are two notes. Markdown is rendered; a fenced mermaid block draws a diagram, so a flow, a state machine, a sequence or a tree is mermaid, and a chart with numbers on an axis is a ```chart block, never a hand-written svg. Pass the same key again to revise that note in place, which is how a checklist grows.",
	card: true,
	inputSchema: schema.object({
		markdown: schema.string({ description: "Note body in Markdown. Put an image on its own line: ![Description](file:assets/preview.png) uses a path relative to the board workspace (not the thread working directory); ![Description](data:image/svg+xml;base64,...) embeds a small image. For charts, use a fenced chart block instead." }),
		title: schema.optional(schema.string({ description: "Short card title, for example the step name." })),
		key: schema.optional(
			schema.string({
				description:
					"Stable name for this note, e.g. 'plan'. Reusing it revises the same card. A [[key]] in your chat answer points at this card, so give every note one and use the same string in both places.",
			}),
		),
		size: schema.optional(
			schema.union(["compact", "normal", "wide", "tall"].map((size) => schema.literal(size)), {
				description:
					"Card size for the form, not for emphasis: 'wide' for a chart or table with more than ten columns or points, 'compact' for a three-line note, 'tall' for a long checklist or trace. Leave it out on almost every card.",
			}),
		),
		after: schema.optional(
			schema.array(schema.string(), {
				description: "Keys or ids of the cards this one builds on. The board draws an arrow from each.",
			}),
		),
	}),
	route: "/card/note",
	prepare(params) {
		return { body: {
			markdown: params.markdown,
			...(params.title ? { title: params.title } : {}),
			...(params.key ? { key: params.key } : {}),
			...(params.size ? { size: params.size } : {}),
			...(params.after?.length ? { after: params.after } : {}),
		} };
	},
	format(result, params) {
		const what = result.updated ? "Revised" : "Added";
		// The key is how a later turn revises this card and how a [[key]] in the chat finds it.
		const key = result.card?.key ?? params.key ?? "";
		const said = `${what} board note${params.title ? `: ${params.title}` : ""}${key ? ` (key [[${key}]])` : ""}.`;
		return {
			content: [{ type: "text", text: typeof result.report === "string" && result.report ? `${said} ${result.report}` : said }],
			details: { cardId: result.cardId },
		};
	},
};

const htmlTool = {
	name: "board_html",
	label: "Board html",
	description:
		"Put an interactive html page on the user's board as its own card. The page renders in a sandboxed frame and its scripts run, so buttons and other interactive pieces work. Send the page inline in `html`, or name a workspace file in `path` and the daemon reads it. The frame has no origin of its own: the page cannot read the board, cookies or storage. It may ask the board three things by posting a message to its parent and waiting for the board's hello first: { type: 'pi-studio.html.request', nonce, id, method: 'ping' } answers { ok: true }; method 'reveal' with params { path } reveals a workspace file in the files drawer; method 'note' with params { markdown, title?, key? } writes a note card. Nothing else is offered.",
	card: true,
	inputSchema: schema.object({
		html: schema.optional(schema.string({ description: "The page itself, inline. Takes precedence over path." })),
		path: schema.optional(schema.string({ description: "Workspace file to read the page from, when html is not sent." })),
		title: schema.optional(schema.string({ description: "Short card title, for example the step name." })),
		key: schema.optional(
			schema.string({
				description:
					"Stable name for this card, e.g. 'plan'. Reusing it revises the same card. A [[key]] in your chat answer points at this card, so give every card one and use the same string in both places.",
			}),
		),
		size: schema.optional(
			schema.union(["compact", "normal", "wide", "tall"].map((size) => schema.literal(size)), {
				description:
					"Card size for the form, not for emphasis: 'wide' for a chart or table with more than ten columns or points, 'compact' for a three-line note, 'tall' for a long checklist or trace. Leave it out on almost every card.",
			}),
		),
		after: schema.optional(
			schema.array(schema.string(), {
				description: "Keys or ids of the cards this one builds on. The board draws an arrow from each.",
			}),
		),
	}),
	route: "/card/html",
	prepare(params) {
		return { body: {
			...(params.html ? { html: params.html } : {}),
			...(params.path ? { path: params.path } : {}),
			...(params.title ? { title: params.title } : {}),
			...(params.key ? { key: params.key } : {}),
			...(params.size ? { size: params.size } : {}),
			...(params.after?.length ? { after: params.after } : {}),
		} };
	},
	format(result, params) {
		const what = result.updated ? "Revised" : "Added";
		const key = result.card?.key ?? params.key ?? "";
		const said = `${what} board html${params.title ? `: ${params.title}` : ""}${key ? ` (key [[${key}]])` : ""}.`;
		return {
			content: [{ type: "text", text: said }],
			details: { cardId: result.cardId },
		};
	},
};

const askTool = {
	name: "board_ask",
	label: "Ask on board",
	description:
		"Ask the human a question on the board and wait for their click. Use it for a decision that is genuinely theirs instead of guessing, or when two readings of the request lead to different work. Blocks this turn until they answer or the question expires. Set `multiple: true` when more than one of the options can apply: the human then ticks boxes and sends them together, and the answer is all of them. Ask several decisions at once with `questions`, up to five: each lands on its own tab and the answer comes back as one line per question.",
	inputSchema: schema.object({
		question: schema.optional(
			schema.string({ description: "The question, in one or two sentences. Leave it out when you ask several with `questions`." }),
		),
		options: schema.optional(
			schema.array(schema.string(), { description: "Two to four choices they can click, each a short phrase." }),
		),
		questions: schema.optional(
			schema.array(
				schema.object({
					question: schema.string({ description: "One question, in one or two sentences." }),
					options: schema.array(schema.string(), { description: "Two to four choices they can click, each a short phrase." }),
					multiple: schema.optional(
						schema.boolean({ description: "Let them tick more than one option on this tab. Defaults to false." }),
					),
					allowFreeText: schema.optional(
						schema.boolean({ description: "Also allow a typed answer on this tab. Defaults to true." }),
					),
				}),
				{
					description:
						"Up to five questions asked together, one tab each, sent in one go. Use it instead of several board_ask calls when the answers belong together.",
				},
			),
		),
		title: schema.optional(schema.string({ description: "Optional card title." })),
		allowFreeText: schema.optional(schema.boolean({ description: "Also allow a typed answer. Defaults to true." })),
		multiple: schema.optional(
			schema.boolean({
				description:
					"Let the human pick more than one option. Defaults to false, where one click answers the question.",
			}),
		),
	}),
	route: "/card/ask",
	longRunning: true,
	prepare(params) {
		const listed = Array.isArray(params.questions) ? params.questions.filter((one) => one && one.question) : [];
		if (!listed.length && !params.question) {
			return { receipt: {
				content: [
					{ type: "text", text: "Nothing was asked: give `question` and `options`, or a `questions` list of the same." },
				],
			} };
		}
		// The card has one row of tabs, so more than five questions wants a second card rather than a
		// scroll, and the daemon refuses the same number.
		if (listed.length > 5) {
			return { receipt: { content: [{ type: "text", text: "A card asks up to five questions. Ask these five, then ask the rest." }] } };
		}
		return { body: {
			...(listed.length ? { questions: listed } : {}),
			...(params.question ? { question: params.question } : {}),
			...(Array.isArray(params.options) ? { options: params.options } : {}),
			...(params.title ? { title: params.title } : {}),
			...(typeof params.allowFreeText === "boolean" ? { allowFreeText: params.allowFreeText } : {}),
			...(params.multiple === true ? { multiple: true } : {}),
		} };
	},
	format(result, params, body) {
		// A question that took several answers comes back as the list, so the child reads the picks
		// rather than one line it would have to split again. A card of tabs comes back one line per tab.
		const picked = Array.isArray(result.answers) && result.answers.length ? result.answers : null;
		const said = !picked
			? `The human answered: ${result.answer}`
			: body.questions?.length
				? `The human answered all ${picked.length} questions: ${picked.map((one, at) => `${at + 1}) ${one}`).join(" · ")}`
				: `The human chose: ${picked.join(", ")}`;
		return {
			content: [{ type: "text", text: said }],
			details: { cardId: result.cardId, answer: result.answer, ...(picked ? { answers: picked } : {}) },
		};
	},
};

const threadTool = {
	name: "board_thread",
	label: "Spawn a thread",
	description:
		"Spawn a child thread on the board and wait for it. The child has its own session, its own worktree cut from yours, and the role you give it, and its last message comes back to you as the result. Call it twice in one turn to run two children side by side. A thread spawned this way cannot spawn further threads, and the timeout is the only thing that ends a child you are waiting on.",
	inputSchema: schema.object({
		title: schema.string({ description: "Short name for the child's card." }),
		task: schema.string({
			description:
				"The child's whole assignment: goal and why, bounded scope or the one question, known evidence and paths, acceptance criteria, the checks it may run, and the output you want back.",
		}),
		role: schema.optional(
			schema.union(["scout", "implement", "review", "chore", "architect"].map((role) => schema.literal(role)), {
				description:
					"scout maps unknown files and relationships; implement changes one coherent slice; review judges an artifact against the goal; chore runs separable tests, checks and maintenance; architect settles one structural decision, read-only.",
			}),
		),
		after: schema.optional(
			schema.array(schema.string(), {
				description:
					"Card or thread ids this child hangs under, one arrow drawn from each. Use them to show what the child follows from, chronological or logical.",
			}),
		),
		harness: schema.optional(schema.union([schema.literal("pi"), schema.literal("agy")], { description: "Harness override; otherwise the board selects the harness." })),
		provider: schema.optional(schema.string({ description: "Provider override, together with model." })),
		model: schema.optional(schema.string({ description: "Model override, together with provider." })),
		thinking: schema.optional(
			schema.union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => schema.literal(level)), {
				description: "Thinking override; otherwise the role's own level.",
			}),
		),
		timeoutSeconds: schema.optional(schema.number({ description: "Hard limit on the child's run. Default 600, at most 3600." })),
		maxTurns: schema.optional(schema.number({ description: "Turn ceiling, reported rather than enforced." })),
		maxCostUsd: schema.optional(schema.number({ description: "Cost ceiling, reported rather than enforced." })),
	}),
	route: "/thread/spawn",
	longRunning: true,
	prepare(params) {
		return { body: {
			title: params.title,
			task: params.task,
			...(params.role ? { role: params.role } : {}),
			...(params.after?.length ? { after: params.after } : {}),
			...(params.harness !== undefined ? { harness: params.harness } : {}),
			...(params.provider !== undefined ? { provider: params.provider } : {}),
			...(params.model !== undefined ? { model: params.model } : {}),
			...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
			...(Number.isFinite(params.timeoutSeconds) ? { timeoutSeconds: params.timeoutSeconds } : {}),
			...(Number.isFinite(params.maxTurns) ? { maxTurns: params.maxTurns } : {}),
			...(Number.isFinite(params.maxCostUsd) ? { maxCostUsd: params.maxCostUsd } : {}),
		} };
	},
	format(result) {
		const crossed = [
			result.breached?.timeout ? "timed out" : "",
			result.breached?.turns ? "over its turn ceiling" : "",
			result.breached?.cost ? "over its cost ceiling" : "",
		].filter(Boolean);
		const spent = `$${(result.usage?.cost ?? 0).toFixed(2)}, ${result.usage?.turns ?? 0} turns`;
		const head = `Child ${result.cardId} ${result.status ?? "done"} — ${spent}${crossed.length ? ` (${crossed.join(", ")})` : ""}`;
		return {
			content: [{ type: "text", text: `${head}\n\n${String(result.output ?? "").trim() || "(the child said nothing)"}` }],
			details: result,
		};
	},
};

const skillTool = {
	name: "board_skill",
	label: "Board skill",
	description:
		"Load the chart documentation before writing your first ```chart block in a session. Returns the grammar, the rules that keep a chart legible in a small card, and worked examples.",
	inputSchema: schema.object({
		name: schema.literal("chart", { description: "The skill to load. `chart` is the only one so far." }),
	}),
	route: "/skill",
	prepare(params) {
		return { body: { name: params.name } };
	},
	format(result) {
		return { content: [{ type: "text", text: result.text }] };
	},
};

const closeTool = {
	name: "board_close",
	label: "Close a card",
	description:
		"Close a card that is spent, to keep the board readable. A superseded option, a question that no longer matters. A child you spawned needs no close: the board puts its card away itself once you have its answer. Only close a card you are certain no other card refers to and that plays no part in the work still going: this cannot be undone from here. A pinned card cannot be closed, and never the card you answer on. When several cards have gone stale, say so and offer to clean the board rather than closing them unasked.",
	inputSchema: schema.object({
		card: schema.string({ description: "The card's key, or its id." }),
	}),
	route: "/close",
	prepare(params) {
		return { body: { cardId: params.card } };
	},
	format(result, params) {
		return {
			content: [{ type: "text", text: `Closed ${params.card}.` }],
			details: { cardId: result.closed ?? params.card },
		};
	},
};

const collectTool = {
	name: "board_collect",
	label: "Free merged children",
	description:
		"After integrating work from children you spawned, call this before your final reply. An empty call collects eligible children; childId limits the call to one. Collection permanently removes the card, transcript, worktree and branch. Read the kept reasons and retry if a child is still exiting. If only leftover files block cleanup and you can discard them, use force: true with that child's full ID. Force still requires Git to verify the committed work is integrated. If proof fails, leave the child for the human to review in the board's trash preview.",
	inputSchema: schema.object({
		childId: schema.optional(schema.string({ description: "Full child ID returned by board_thread. Required for force." })),
		force: schema.optional(schema.boolean({ description: "Permanently discard leftover local files in this one child's worktree after Git proves its commit is integrated." })),
	}, { additionalProperties: false }),
	route: "/thread/collect",
	prepare(params) {
		return { body: { childId: params.childId, force: params.force } };
	},
	format(result) {
		const removed = Array.isArray(result.removed) ? result.removed : [];
		const kept = Array.isArray(result.kept) ? result.kept : [];
		const named = (one) => one.title ?? one.id;
		const freed = removed.length
			? `Freed ${removed.length} of this thread's children: ${removed.map(named).join(", ")}.`
			: kept.length
				? "Nothing was freed."
				: "Nothing was freed: this thread has no finished child ready to collect.";
		const held = kept.map((one) => `Kept ${named(one)} [${one.id}]: ${one.reason}.`);
		const receipts = removed.flatMap((one) => [
			...(one.discardedChanges ? [`Discarded ${one.discardedChanges} uncommitted change(s) in ${named(one)}.`] : []),
			...(one.warning ? [`Cleanup incomplete for ${named(one)}: ${one.warning}`] : []),
		]);
		return { content: [{ type: "text", text: [freed, ...held, ...receipts].join("\n") }], details: { removed, kept } };
	},
};

const waitTool = {
	name: "board_wait",
	label: "Wait for a thread",
	description:
		"Wait for another thread on the same board to finish, then carry on — for chaining, like merging work after the thread that made it is done. Blocks this turn until that thread settles or `timeoutSeconds` lapses (default 600). Give the full thread id or its first few characters; a prefix that names one thread resolves to it. The answer says `done`, `failed`, `stopped` or `timeout`: on a timeout the thread is still running and you decide — wait again, alert the human, or take the safe route. A thread that already finished answers at once; idle and unanswered reads `failed`, never `done`.",
	inputSchema: schema.object({
		threadId: schema.string({
			description: "The thread to wait for: its full id, or a unique first part of it — the first 8 characters are enough.",
		}),
		timeoutSeconds: schema.optional(
			schema.number({ description: "How long to wait before giving up, in seconds. Default 600, at most 3600." }),
		),
	}),
	route: "/thread/wait",
	longRunning: true,
	prepare(params) {
		return { body: {
			threadId: params.threadId,
			...(Number.isFinite(params.timeoutSeconds) ? { timeoutSeconds: params.timeoutSeconds } : {}),
		} };
	},
	format(result) {
		const waited = Math.round((result.waitedMs ?? 0) / 1000);
		const head = `Thread ${result.threadId} ${result.status} — waited ${waited}s`;
		const still = result.timedOut ? " It is still running; wait again, alert the human, or take the safe route." : "";
		const said = String(result.output ?? "").trim();
		return {
			content: [{ type: "text", text: `${head}.${still}${said ? `\n\n${said}` : ""}` }],
			details: result,
		};
	},
};

const reportStatusTool = {
	name: "report_status",
	label: "Report status",
	description:
		"Report the phase of the work in front of you, so other threads can cooperate without colliding — a fuzzy semaphore, not a lock. Use `reading` while scouting or reviewing, `writing` while producing code or docs in your own worktree, `merging` before a merge, rebase or other git operation that touches every worktree, and `system` before a network, docker or filesystem operation with global effect. Report when the phase changes, not on every step. Clearing comes automatically when this thread finishes: done clears silently, a failure leaves its error as the note. Pass `idle` to clear it yourself.",
	inputSchema: schema.object({
		status: schema.union(["reading", "writing", "merging", "system", "idle"].map((status) => schema.literal(status)), {
			description:
				"The phase of the work: reading is scouting or reviewing, writing is producing in your own worktree, merging is a merge, rebase or other git operation touching every worktree, system is a global network, docker or filesystem operation, idle clears the report.",
		}),
		note: schema.optional(schema.string({ description: "One line saying why the thread is there, for the threads it warns." })),
	}),
	route: "/thread/status",
	prepare(params) {
		return { body: {
			status: params.status,
			...(params.note ? { note: params.note } : {}),
		} };
	},
	format(result) {
		const said = `${result.status}${result.note ? ` — ${result.note}` : ""}`;
		return { content: [{ type: "text", text: `Reported ${said}.` }], details: result };
	},
};

const boardStatusTool = {
	name: "get_board_status",
	label: "Board status",
	description:
		"Read what every thread on this board is doing right now: the phase each running thread reported and a note where it left one. Pull it before a merge, rebase or other operation that touches every worktree — the first-message board status is stale by then. Running children carry no tools, so they read by their role and are marked default. A settled thread appears only with the error or the stop that ended it. Also reads human-authored links between cards.",
	inputSchema: schema.object({
		linkOffset: schema.optional(schema.integer({ minimum: 0, description: "Start at a later page of manual links. Use the nextLinkOffset from the previous result." })),
	}),
	route: "/thread/board-status",
	prepare(params) {
		return { body: { linkOffset: params.linkOffset } };
	},
	format(result) {
		const threads = Array.isArray(result.threads) ? result.threads : [];
		const lines = threads.map(
			(one) => `- ${one.threadId.slice(0, 8)} — ${one.title || "this thread"} (${one.status})${one.reported ? ` · ${ageOf(one.at)}` : " (default)"}${one.note ? ` — ${String(one.note).replace(/\s+/g, " ").slice(0, 140)}` : ""}`,
		);
		const phases = lines.length ? `The board's phases:\n${lines.join("\n")}` : "Nobody is mid-phase on this board.";
		const more = result.nextLinkOffset === undefined ? "" : `More board links: call get_board_status with linkOffset: ${result.nextLinkOffset}.`;
		return { content: [{ type: "text", text: [phases, result.links, more].filter(Boolean).join("\n\n") }], details: result };
	},
};

const TOOLS = [noteTool, htmlTool, askTool, threadTool, skillTool, closeTool, collectTool, waitTool, reportStatusTool, boardStatusTool];

export function boardTools(settings) {
	const rules = cardRules(settings);
	return TOOLS.map((tool) => tool.card && rules ? { ...tool, description: `${tool.description} ${rules}` } : tool);
}

/** Validate the JSON Schema keywords used by these tools. Routes enforce board-specific rules. */
function matches(input, value) {
	if (input.anyOf) return input.anyOf.some((one) => matches(one, value));
	if (Object.hasOwn(input, "const") && value !== input.const) return false;
	switch (input.type) {
		case "object":
			return value !== null && typeof value === "object" && !Array.isArray(value)
				&& (input.required ?? []).every((key) => Object.hasOwn(value, key))
				&& Object.entries(value).every(([key, entry]) => Object.hasOwn(input.properties, key)
					? matches(input.properties[key], entry) : input.additionalProperties !== false);
		case "array": return Array.isArray(value) && value.every((entry) => matches(input.items, entry));
		case "integer": return Number.isInteger(value) && (input.minimum === undefined || value >= input.minimum);
		case "number": return Number.isFinite(value);
		default: return typeof value === input.type;
	}
}

export function validBoardToolArguments(tool, args) {
	return matches(tool.inputSchema, args);
}

export async function readBoardResponse(path, response) {
	const text = await response.text();
	if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text.slice(0, 300)}`.trim());
	return JSON.parse(text);
}

export async function runBoardTool(tool, params, call) {
	const prepared = tool.prepare(params);
	if (prepared.receipt) return { result: prepared.receipt, isError: true };
	try {
		const result = await call(tool.route, prepared.body);
		return { result: tool.format(result, params, prepared.body) };
	} catch (error) {
		// Pi treats question expiry as advice to continue; MCP still flags the route refusal.
		const text = tool === askTool && String(error.message).includes("409")
			? "Nobody answered that question in time. Decide sensibly and say what you assumed."
			: `The board refused that: ${error.message}`;
		return { result: { content: [{ type: "text", text }] }, isError: true };
	}
}
