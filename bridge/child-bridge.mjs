/**
 * The board's side of a Pi thread. Studio loads this extension and passes the address and
 * credentials through the environment. A run started without Studio registers no board tools.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { boardTools, readBoardResponse, runBoardTool } from "./board-tools.mjs";

const BASE = process.env.PI_STUDIO_URL ?? "";
const TOKEN = process.env.PI_STUDIO_TOKEN ?? "";
const WORKSPACE = process.env.PI_STUDIO_WORKSPACE ?? "";
const THREAD = process.env.PI_STUDIO_THREAD ?? "";
const VERBOSITY = process.env.PI_STUDIO_CARDS_VERBOSITY ?? "";
const OFF = (process.env.PI_STUDIO_CARDS_OFF ?? "").split(",").filter(Boolean);

function attached() {
	return Boolean(BASE && TOKEN && WORKSPACE);
}

const DETACHED = "This run has no board behind it, so nothing was shown to the user.";

async function call(path, body) {
	const query = `token=${encodeURIComponent(TOKEN)}&workspace=${encodeURIComponent(WORKSPACE)}`;
	const response = await fetch(`${BASE}${path}?${query}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ...body, threadRoot: THREAD }),
	});
	return readBoardResponse(path, response);
}

export default function boardBridge(pi) {
	if (!attached()) return;
	for (const tool of boardTools({ verbosity: VERBOSITY, off: OFF })) {
		pi.registerTool(defineTool({
			name: tool.name,
			label: tool.label,
			description: tool.description,
			parameters: tool.inputSchema,
			async execute(_id, args) {
				if (!attached()) return { content: [{ type: "text", text: DETACHED }] };
				return (await runBoardTool(tool, args, call)).result;
			},
		}));
	}
}
