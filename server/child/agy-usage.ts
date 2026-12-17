import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type AgyUsageWindow = {
	group: string;
	id: string;
	label: string;
	window: string;
	remainingPercent?: number;
	resetsAt?: string;
};

export type AgyUsage = { windows: AgyUsageWindow[]; sampledAt?: number; stale: boolean; trouble?: string };

const run = promisify(execFile);
const TTL_MS = 60_000;
let cached: { result: AgyUsage; until: number } | undefined;
let inFlight: Promise<AgyUsage> | undefined;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function readWindows(output: string): AgyUsageWindow[] {
	const envelope = record(JSON.parse(output));
	// agy 1.6.0 reports account quota in command.data, independently of per-turn token usage.
	const groups = record(record(envelope?.command)?.data)?.groups;
	if (envelope?.status === "ERROR" || !Array.isArray(groups)) throw new Error("agy did not return quota groups");
	return groups.flatMap((entry: unknown) => {
		const group = record(entry);
		if (typeof group?.name !== "string" || !Array.isArray(group.buckets)) throw new Error("agy returned an invalid quota group");
		const name = group.name;
		return group.buckets.map((value: unknown) => {
			const bucket = record(value);
			if (typeof bucket?.id !== "string" || typeof bucket.name !== "string" || typeof bucket.window !== "string") {
				throw new Error("agy returned an invalid quota bucket");
			}
			const { remaining_fraction: fraction, reset_time: reset } = bucket;
			return {
				group: name, id: bucket.id, label: bucket.name, window: bucket.window,
				...(typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? { remainingPercent: fraction * 100 } : {}),
				...(typeof reset === "string" && reset ? { resetsAt: reset } : {}),
			};
		});
	});
}

async function sample(): Promise<AgyUsage> {
	const bin = process.env.PI_STUDIO_AGY_BIN || process.env.AGY_BIN || "agy";
	let stdout: string;
	try {
		({ stdout } = await run(bin, ["usage", "--json"], { shell: false, timeout: 15_000, killSignal: "SIGKILL" }));
	} catch (error) {
		const failure = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string };
		if (failure.code === "ENOENT") throw new Error("agy binary not found; install agy or set PI_STUDIO_AGY_BIN");
		if (failure.killed) throw new Error("agy usage did not finish in 15s");
		const detail = failure.stderr?.trim().split("\n").at(-1)?.slice(0, 200);
		throw new Error(detail || `agy usage failed (${failure.code ?? "no exit code"})`);
	}
	return { windows: readWindows(stdout), sampledAt: Date.now(), stale: false };
}

/** Force bypasses the TTL, but still shares a probe already in flight. Failed reads keep the last sample. */
export function getAgyUsage(force = false): Promise<AgyUsage> {
	if (inFlight) return inFlight;
	if (!force && cached && Date.now() < cached.until) return Promise.resolve(cached.result);
	inFlight = sample()
		.catch((error: unknown): AgyUsage => ({
			windows: cached?.result.windows ?? [],
			...(cached?.result.sampledAt !== undefined ? { sampledAt: cached.result.sampledAt } : {}),
			stale: true,
			trouble: `Could not read agy quota: ${error instanceof Error ? error.message : String(error)}`,
		}))
		.then(result => {
			cached = { result, until: Date.now() + TTL_MS };
			return result;
		})
		.finally(() => { inFlight = undefined; });
	return inFlight;
}
