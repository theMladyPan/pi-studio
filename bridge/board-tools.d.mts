export type BoardCardRules = { verbosity?: string; off?: readonly string[] };

export type BoardToolName =
	| "board_note" | "board_html" | "board_ask" | "board_thread" | "board_skill"
	| "board_close" | "board_collect" | "board_wait" | "report_status" | "get_board_status";

export type BoardToolSchema = {
	type?: "object" | "array" | "string" | "boolean" | "number" | "integer";
	description?: string;
	properties?: Record<string, BoardToolSchema>;
	required?: readonly string[];
	additionalProperties?: boolean;
	items?: BoardToolSchema;
	anyOf?: readonly BoardToolSchema[];
	const?: string;
	minimum?: number;
};

export type BoardTool = {
	name: BoardToolName;
	label: string;
	description: string;
	inputSchema: BoardToolSchema & { type: "object"; properties: Record<string, BoardToolSchema> };
	route: string;
	longRunning?: boolean;
};

export type BoardToolResult = { content: { type: "text"; text: string }[]; details?: unknown };

export function boardTools(settings?: BoardCardRules): BoardTool[];
export function validBoardToolArguments(tool: BoardTool, args: unknown): args is Record<string, unknown>;
export function readBoardResponse(path: string, response: Response): Promise<unknown>;
export function runBoardTool(
	tool: BoardTool,
	params: Record<string, unknown>,
	call: (path: string, body: Record<string, unknown>) => Promise<unknown>,
): Promise<{ result: BoardToolResult; isError?: true }>;
