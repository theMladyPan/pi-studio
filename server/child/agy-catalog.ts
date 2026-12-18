import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_THINKING_LEVELS } from "../models.ts";
import { AcpClient, spawnAcpProcess } from "./acp.ts";
import type { AcpConfigOption, AcpModel } from "./acp.ts";

export type AgyCatalogEntry = { provider: "agy"; id: string; name: string; thinkingLevels: string[] };
export type AgyCatalog = { models: AgyCatalogEntry[]; thinkingLevels: string[]; trouble: string };

const TTL_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const THINKING_SUFFIX = /-(low|medium|high|xhigh)$/;
let cached: { catalog: AgyCatalog; until: number } | undefined;
let inFlight: Promise<AgyCatalog> | undefined;

function failed(trouble: string): AgyCatalog {
	return { models: [], thinkingLevels: [], trouble };
}

function fromSession(configOptions: readonly AcpConfigOption[] = [], availableModels: readonly AcpModel[] = []): AgyCatalog {
	const choices = configOptions.find(option => option.id === "model")?.options;
	const thoughtOptions = configOptions.find(option => option.id === "thought_level")?.options;
	const thinkingLevels = thoughtOptions?.length ? [...new Set(thoughtOptions.map(option => option.value))] : [...AGY_THINKING_LEVELS];
	const variants = new Map<string, Set<string>>();
	const families = new Map<string, string>();
	for (const { modelId, name } of availableModels) {
		const match = THINKING_SUFFIX.exec(modelId);
		const family = match ? modelId.slice(0, match.index) : modelId;
		if (match) {
			const levels = variants.get(family) ?? new Set<string>();
			levels.add(match[1]);
			variants.set(family, levels);
		}
		if (!families.has(family) || !match) families.set(family, match ? name.replace(/\s*\((?:low|medium|high|xhigh)\)$/i, "") : name);
	}
	const advertised = choices?.length ? choices.map(({ value, name }) => [value, name] as const) : families;
	const models = Array.from(advertised, ([id, name]): AgyCatalogEntry => ({
		provider: "agy", id, name,
		thinkingLevels: variants.has(id) ? AGY_THINKING_LEVELS.filter(level => variants.get(id)?.has(level)) : [...thinkingLevels],
	}));
	return models.length ? { models, thinkingLevels, trouble: "" } : failed("agy advertised no models");
}

function remember(catalog: AgyCatalog): AgyCatalog {
	cached = { catalog, until: Date.now() + (catalog.trouble ? RETRY_MS : TTL_MS) };
	return catalog;
}

/** A live session can update the picker without launching another process. An empty snapshot conveys no choices. */
export function refreshAgyCatalogFromSession(configOptions: readonly AcpConfigOption[] | undefined, availableModels?: readonly AcpModel[]): void {
	const catalog = fromSession(configOptions, availableModels);
	if (catalog.models.length) remember(catalog);
}

async function probe(timeoutMs: number): Promise<AgyCatalog> {
	const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "studio-agy-catalog-"));
	let client: AcpClient | undefined;
	try {
		const env = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir };
		client = new AcpClient(spawnAcpProcess({ cwd: dir, env }), { initializeTimeoutMs: timeoutMs, sessionTimeoutMs: timeoutMs });
		await client.initialize();
		const session = await client.openSession({ cwd: dir, mcpServers: [] });
		await client.close(session.sessionId);
		return fromSession(session.configOptions, session.models?.availableModels);
	} finally {
		try { await client?.terminate(); }
		finally { await rm(dir, { recursive: true, force: true }); }
	}
}

/** Read lazily. Force bypasses the TTL but still shares any probe already in flight. */
export function agyCatalog({ force = false, timeoutMs = 10_000 }: { force?: boolean; timeoutMs?: number } = {}): Promise<AgyCatalog> {
	if (inFlight) return inFlight;
	if (!force && cached && Date.now() < cached.until) return Promise.resolve(cached.catalog);
	const before = cached;
	inFlight = probe(timeoutMs)
		.catch((error: unknown) => {
			const cause = error instanceof Error ? error.cause : undefined;
			if ((cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
				return failed("agy binary not found; install agy or set PI_STUDIO_AGY_BIN");
			}
			return failed(`Could not read the agy catalogue: ${error instanceof Error ? error.message : String(error)}`);
		})
		.then(result => cached && cached !== before ? cached.catalog : remember(result))
		.finally(() => { inFlight = undefined; });
	return inFlight;
}
