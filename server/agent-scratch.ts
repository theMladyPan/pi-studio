import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { log } from "./logs.ts";

const DAY = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL = 15 * 60 * 1000;
const BOOT = /^d([1-9]\d*)-[a-f0-9]{12}$/;
const THREAD = /^[a-z0-9][a-z0-9-]{0,99}$/i;
const TOMBSTONE = /^\.sweep-[a-f0-9-]{36}$/;

type Lease = { groups: number[]; pending: boolean; idleSince: number; retired: boolean };
const leaseFile = (dir: string) => join(dir, "lease.json");
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
const pid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;

/** An unknown answer, including a reused PID or EPERM, is never proof a writer has gone. */
function gone(id: number) {
	try {
		process.kill(id, 0);
		return false;
	} catch (error) {
		return errno(error) === "ESRCH";
	}
}

function privateDirectory(path: string) {
	const stat = lstatSync(path);
	return stat.isDirectory() && (!process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0));
}

function ensurePrivateDirectory(path: string) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	if (!privateDirectory(path)) throw new Error(`Studio agent scratch must be a private directory: ${path}`);
}

function readLease(dir: string): Lease | null {
	const file = leaseFile(dir);
	try {
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.size > 64 * 1024) return null;
		const value = JSON.parse(readFileSync(file, "utf8"));
		return value && Array.isArray(value.groups) && value.groups.every(pid) && typeof value.pending === "boolean" &&
			typeof value.retired === "boolean" && Number.isFinite(value.idleSince) && value.idleSince >= 0 ? value : null;
	} catch {
		return null;
	}
}

function saveLease(dir: string, value: Lease) {
	const staging = join(dir, `.lease-${randomUUID()}`);
	writeFileSync(staging, JSON.stringify(value), { flag: "wx", mode: 0o600 });
	renameSync(staging, leaseFile(dir));
}

function scratchRoot() {
	const override = process.env.PI_STUDIO_AGENT_SCRATCH_ROOT;
	if (override) {
		if (!isAbsolute(override)) throw new Error("PI_STUDIO_AGENT_SCRATCH_ROOT must be an absolute path");
		return resolve(override);
	}
	const xdg = process.env.XDG_CACHE_HOME;
	return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache"), "pi-studio", "agent-scratch");
}

export const isolateAgentProcessGroup = process.platform !== "win32";

/** One namespace per daemon boot. The parent is a trusted setting, never a path supplied by a thread. */
export function makeAgentScratch(root: string, { now = Date.now, processGone = gone, canSweep = isolateAgentProcessGroup } = {}) {
	// Keep this component short: some tools put Unix sockets in TMPDIR.
	const boot = `d${process.pid}-${randomBytes(6).toString("hex")}`;
	const own = join(root, boot);
	let initialized = false;
	const removing = new Set<string>();
	const checkedThread = (thread: string) => {
		if (!THREAD.test(thread)) throw new Error("invalid Studio thread ID for scratch");
		return join(own, thread);
	};

	async function removeTombstone(path: string) {
		if (removing.has(path)) return;
		removing.add(path);
		try {
			await rm(path, { recursive: true, force: true });
		} finally {
			removing.delete(path);
		}
	}

	async function sweepThread(bootDir: string, name: string) {
		const dir = join(bootDir, name);
		if (!privateDirectory(dir)) return;
		if (TOMBSTONE.test(name)) return removeTombstone(dir);
		if (!THREAD.test(name)) return;
		const lease = readLease(dir);
		if (!lease || lease.pending || lease.groups.some((group) => !processGone(-group))) return;
		if (!lease.retired) {
			// After a crash we cannot know when the last writer left; start the clock when observed.
			if (!lease.idleSince) {
				saveLease(dir, { ...lease, groups: [], idleSince: now() });
				return;
			}
			if (now() - lease.idleSince < DAY) return;
		}
		// Rename before asynchronous deletion so a resumed thread can never reopen the directory being removed.
		const tombstone = join(bootDir, `.sweep-${randomUUID()}`);
		renameSync(dir, tombstone);
		await removeTombstone(tombstone);
	}

	function report(error: unknown) {
		if (errno(error) !== "ENOENT") log("warning", "agent-scratch", String(error));
	}

	return {
		prepare(thread: string) {
			const dir = checkedThread(thread);
			ensurePrivateDirectory(root);
			if (!initialized) {
				mkdirSync(own, { mode: 0o700 });
				initialized = true;
			}
			for (const path of [own, dir]) ensurePrivateDirectory(path);
			const tmp = join(dir, "tmp");
			const large = join(dir, "large");
			for (const path of [tmp, large]) ensurePrivateDirectory(path);
			const prior = readLease(dir);
			if (!prior) {
				try {
					lstatSync(leaseFile(dir));
					throw new Error(`Studio agent scratch lease is unreadable: ${dir}`);
				} catch (error) {
					if (errno(error) !== "ENOENT") throw error;
				}
			}
			// Persist a pending launch before spawn. If the daemon crashes between spawn and recording
			// the process group, that directory is deliberately unverifiable and cannot be swept.
			const lease = { groups: prior?.groups.filter((group) => !canSweep || !processGone(-group)) ?? [], pending: true, idleSince: 0, retired: false };
			saveLease(dir, lease);
			return {
				tmp, large,
				launched(processId?: number) {
					if (pid(processId)) lease.groups.push(processId);
					lease.pending = Boolean(prior?.pending);
					saveLease(dir, lease);
				},
				closed() {
					try {
						if (!canSweep || ![root, own, dir].every(privateDirectory)) return;
						const current = readLease(dir);
						if (!current || current.pending || current.groups.some((group) => !processGone(-group))) return;
						saveLease(dir, { ...current, groups: [], idleSince: now() });
						if (current.retired) void sweepThread(own, thread).catch(report);
					} catch (error) { report(error); }
				},
			};
		},
		retire(thread: string) {
			if (!canSweep) return;
			try {
				const dir = checkedThread(thread);
				if (![root, own, dir].every(privateDirectory)) return;
				const lease = readLease(dir);
				if (!lease) return;
				saveLease(dir, { ...lease, retired: true });
				void sweepThread(own, thread).catch(report);
			} catch (error) { report(error); }
		},
		async sweep() {
			if (!canSweep) return;
			try {
				if (!privateDirectory(root)) return;
				for (const name of readdirSync(root)) {
					const id = Number(BOOT.exec(name)?.[1]);
					if (!pid(id) || (name !== boot && !processGone(id))) continue;
					const dir = join(root, name);
					try {
						if (!privateDirectory(dir)) continue;
						for (const thread of readdirSync(dir)) await sweepThread(dir, thread).catch(report);
						if (name !== boot && readdirSync(dir).length === 0) rmdirSync(dir);
					} catch (error) { report(error); }
				}
			} catch (error) { report(error); }
		},
	};
}

// Resolve on first use: imports have no filesystem side effects.
let manager: ReturnType<typeof makeAgentScratch> | undefined;
export const agentScratch = () => (manager ??= makeAgentScratch(scratchRoot()));

export function retireAgentScratch(thread: string) {
	manager?.retire(thread);
}

export function startAgentScratchSweep() {
	const sweep = () => {
		// An invalid setting must not stop the daemon or take down its timer.
		try { void agentScratch().sweep(); }
		catch (error) { log("warning", "agent-scratch", String(error)); }
	};
	setImmediate(sweep).unref();
	setInterval(sweep, SWEEP_INTERVAL).unref();
}
