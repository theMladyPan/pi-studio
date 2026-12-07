/**
 * `pi-studio doctor`: required and optional parts, what was found, and the fix for each gap.
 *
 * Programs are staged on PATH and socket tests supply their own candidates, so the verdicts do
 * not depend on what happens to be installed on this machine.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectReport, formatReport, runDoctor } from "../server/doctor.ts";
import type { DoctorReport } from "../server/doctor.ts";
import { chromeOnPath } from "../server/pdf/chrome.ts";
import { writeManagedPi } from "../test-support/pi-stub.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const launcher = join(root, "bin", "pi-studio");
const noSockets = { candidates: [] };
const required = ["node", "git", "pi"];
const optional = ["kontainer", "pdf", "terminal"];

/** Every folder a case stages, removed when the file finishes. */
const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-studio-doctor-${prefix}-`));
	scratch.push(dir);
	return dir;
}

function executable(dir: string, name: string, body: string): void {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
}

/** A program on PATH that answers with one fixed line, whatever it is asked. */
function program(dir: string, name: string, line: string): void {
	executable(dir, name, `printf '%s\\n' ${JSON.stringify(line)}`);
}

/** A managed pi install shaped the way the app looks for it, with a cli the finder accepts. */
function managedPi(base: string): string {
	return writeManagedPi(join(base, "pi", "agent", "install"), "// the cli a thread is started with\n", "9.9.9").root;
}

type Machine = { binDir: string; env: NodeJS.ProcessEnv; restore: () => void };

/**
 * A machine as the app would see it. PATH is replaced outright, so a real git or node on this
 * machine cannot answer for a staged one that is absent, and `node: false` stages none at all.
 */
function stage(parts: { node?: string | false; git?: boolean; pi?: boolean } = {}): Machine {
	const base = scratchDir("machine");
	const binDir = join(base, "bin");
	const home = join(base, "home");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(home, { recursive: true });
	if (parts.node !== false) program(binDir, "node", parts.node ?? "22.20.0");
	if (parts.git) program(binDir, "git", "git version 2.48.1");
	const env: NodeJS.ProcessEnv = {
		HOME: home,
		PATH: binDir,
		PI_MANAGED_INSTALL_ROOT: join(base, "pi", "agent", "install"),
	};
	if (parts.pi) env.PI_MANAGED_INSTALL_ROOT = managedPi(base);
	const saved = { ...process.env };
	for (const key of Object.keys(process.env)) delete process.env[key];
	Object.assign(process.env, env);
	return {
		binDir,
		env,
		restore: () => {
			for (const key of Object.keys(process.env)) delete process.env[key];
			Object.assign(process.env, saved);
		},
	};
}

/** Run the report with its own printing captured, so a test's output stays its assertions. */
function quietly(run: () => number): { status: number; text: string } {
	const saved = console.log;
	let text = "";
	console.log = (...args: unknown[]) => {
		text += `${args.join(" ")}\n`;
	};
	try {
		return { status: run(), text };
	} finally {
		console.log = saved;
	}
}

/** Run the launcher the way a shell does, with the staged environment, and keep its exit code. */
function runLauncher(env: NodeJS.ProcessEnv, args: string[] = []): Promise<{ status: number; stdout: string; stderr: string }> {
	return new Promise((resolvePromise) => {
		execFile(process.execPath, [launcher, "doctor", ...args], { encoding: "utf8", env, timeout: 60_000 }, (error, stdout, stderr) => {
			const code = (error as (NodeJS.ErrnoException & { code?: number | string }) | null)?.code;
			resolvePromise({ status: error ? (typeof code === "number" ? code : 1) : 0, stdout, stderr });
		});
	});
}

test("missing optional parts are actionable and do not fail doctor in text or JSON", (t) => {
	const machine = stage({ git: true, pi: true });
	t.after(machine.restore);
	const invoked = join(machine.binDir, "invoked");
	for (const name of ["docker", "podman"]) executable(machine.binDir, name, `> "${invoked}"`);
	const report = collectReport(noSockets);
	assert.equal(report.ok, true, formatReport(report));
	assert.deepEqual(report.parts.map((part) => part.part), [...required, ...optional]);
	assert.deepEqual(report.parts.filter((part) => !part.optional).map((part) => part.part), required);
	assert.deepEqual(report.parts.filter((part) => part.optional && !part.ok).map((part) => part.part), optional);
	for (const part of report.parts.filter((part) => part.ok)) assert.equal(part.fix, "", `a part that was found carries no fix: ${part.part}`);
	const { status, text } = quietly(() => runDoctor({}, noSockets));
	assert.equal(status, 0);
	assert.match(text, /^pi-studio \d+\.\d+\.\d+ at /m, text);
	assert.match(text, /node 22\.20\.0/, text);
	assert.match(text, /git version 2\.48\.1/, text);
	assert.match(text, /pi at .*cli\.js/, text);
	assert.match(text, /missing +kontainer +\(optional\).*no Docker or Podman Unix socket found.*cannot show live containers/, text);
	assert.match(text, /fix: .*DOCKER_HOST=unix:\/\/\/path\/to\/socket/, text);
	assert.match(text, /missing +pdf +\(optional\).*text PDFs still work.*charts and diagrams fall back to descriptions/, text);
	assert.match(text, /fix: install Chromium/, text);
	assert.match(text, /missing +terminal +\(optional\).*cannot start a shell/, text);
	assert.match(text, /fix: install util-linux .* or socat/, text);
	assert.match(text, /all required dependencies are here; run pi-studio to start/, text);
	const json = quietly(() => runDoctor({ json: true }, noSockets));
	assert.equal(json.status, 0);
	assert.deepEqual(JSON.parse(json.text), report);
	assert.equal(existsSync(invoked), false, "doctor must not run either engine CLI");
});

test("the browser and PTY advisories use the feature's PATH selection without running it", (t) => {
	const machine = stage({ git: true, pi: true });
	t.after(machine.restore);
	const invoked = join(machine.binDir, "invoked");
	for (const name of ["socat", "chromium"]) executable(machine.binDir, name, `> "${invoked}"`);
	const first = collectReport(noSockets);
	assert.equal(first.parts.find((part) => part.part === "pdf")?.ok, true);
	assert.ok(first.parts.find((part) => part.part === "pdf")?.detail.endsWith("/bin/chromium"));
	assert.equal(first.parts.find((part) => part.part === "terminal")?.ok, true);
	assert.ok(first.parts.find((part) => part.part === "terminal")?.detail.endsWith("/bin/socat"));

	executable(machine.binDir, "google-chrome", `> "${invoked}"`);
	executable(machine.binDir, "script", `> "${invoked}"`);
	assert.equal(chromeOnPath(), join(machine.binDir, "google-chrome"), "doctor did not seed the PDF renderer's cache");
	const second = collectReport(noSockets);
	assert.ok(second.parts.find((part) => part.part === "pdf")?.detail.endsWith("/bin/google-chrome"));
	assert.ok(second.parts.find((part) => part.part === "terminal")?.detail.endsWith("/bin/script"));

	rmSync(join(machine.binDir, "google-chrome"));
	assert.equal(chromeOnPath(), join(machine.binDir, "google-chrome"), "the PDF renderer still caches its selection");
	assert.ok(collectReport(noSockets).parts.find((part) => part.part === "pdf")?.detail.endsWith("/bin/chromium"), "doctor ignores the renderer's cache");
	assert.equal(existsSync(invoked), false, "doctor must not run a browser or PTY helper");
});

test("Kontainer reports the Unix sockets in selection order without connecting", async (t) => {
	const machine = stage({ git: true, pi: true });
	t.after(machine.restore);
	const dir = scratchDir("sockets");
	const docker = join(dir, "docker.sock");
	const podman = join(dir, "podman.sock");
	const notSocket = join(dir, "plain-file.sock");
	writeFileSync(notSocket, "");
	let connections = 0;
	for (const path of [docker, podman]) {
		const server = createServer((connection) => {
			connections += 1;
			connection.destroy();
		});
		await new Promise<void>((done, fail) => server.once("error", fail).listen(path, done));
		t.after(() => new Promise<void>((done) => server.close(() => done())));
	}
	const report = collectReport({ candidates: [
		{ path: notSocket, kind: "docker", cli: "docker" },
		{ path: podman, kind: "podman", cli: "podman" },
		{ path: docker, kind: "docker", cli: "docker" },
	] });
	assert.deepEqual(report.parts.find((part) => part.part === "kontainer"), {
		part: "kontainer", optional: true, ok: true,
		detail: `Unix sockets found: Podman (${podman}) (default); Docker (${docker})`, fix: "",
	});
	const launched = await runLauncher({ ...machine.env, DOCKER_HOST: `unix://${docker}` }, ["--json"]);
	assert.equal(launched.status, 0, launched.stderr);
	const parsed = JSON.parse(launched.stdout) as DoctorReport;
	const kontainer = parsed.parts.find((part) => part.part === "kontainer");
	assert.equal(kontainer?.ok, true);
	assert.ok(kontainer.detail.includes(`Docker (${docker}) (default)`), kontainer.detail);
	assert.equal(connections, 0);
});

test("a bare machine names every missing required part and the command that installs it", (t) => {
	const machine = stage({ node: false });
	t.after(machine.restore);
	const report = collectReport(noSockets);
	assert.equal(report.ok, false, "nothing is installed, so nothing can be whole");
	assert.ok(report.parts.every((part) => !part.ok));
	const text = formatReport(report);
	assert.match(text, /missing node/, text);
	assert.match(text, /fix: install an official Node 22\.18 or newer from https:\/\/nodejs\.org/, text);
	assert.match(text, /missing git/, text);
	assert.match(text, /fix: install git: .*dnf install git.*apt install git.*pacman -S git/, text);
	assert.match(text, /missing pi/, text);
	assert.match(text, /fix: install pi: curl -fsSL https:\/\/pi\.dev\/install\.sh/, text);
	// Without a Node there is no app to start, and the closing line must not promise a board.
	assert.match(text, /node, git, pi are missing: the pi-studio command cannot start until node is there/, text);
	assert.doesNotMatch(text, /the board still starts/, text);
	assert.equal(quietly(() => runDoctor({}, noSockets)).status, 1, "a required gap answers nonzero");
});

test("an old node is reported with what it found and what this copy needs", (t) => {
	const machine = stage({ node: "20.11.0", git: true, pi: true });
	t.after(machine.restore);
	const report = collectReport(noSockets);
	const node = report.parts.find((part) => part.part === "node");
	assert.ok(node);
	assert.equal(node.ok, false);
	assert.match(node.detail, /node 20\.11\.0 at .*bin\/node, and this copy needs/, node.detail);
	assert.match(node.fix, /22\.18 or newer/, node.fix);
	assert.equal(report.parts.find((part) => part.part === "git")?.ok, true, "one old part does not darken the others");
	assert.match(formatReport(report), /node is missing: the pi-studio command cannot start/, "the closing line names the part that stops the start");
});

test("the launcher answers doctor, in text and in JSON, and its exit code carries the verdict", async (t) => {
	const whole = stage({ git: true, pi: true });
	t.after(whole.restore);
	const happy = await runLauncher(whole.env);
	assert.equal(happy.status, 0, happy.stderr);
	assert.match(happy.stdout, /^pi-studio \d+\.\d+\.\d+ at /m, happy.stdout);
	assert.match(happy.stdout, /ok\s+git/, happy.stdout);
	assert.match(happy.stdout, /missing\s+pdf \(optional\)/, happy.stdout);
	const happyJson = await runLauncher(whole.env, ["--json"]);
	assert.equal(happyJson.status, 0, happyJson.stderr);
	const ready = JSON.parse(happyJson.stdout) as DoctorReport;
	assert.equal(ready.ok, true);
	assert.deepEqual(ready.parts.filter((part) => part.optional && !part.ok && part.part !== "kontainer").map((part) => part.part), ["pdf", "terminal"]);

	const missingPath = { ...whole.env, PATH: scratchDir("empty-path") };
	const missing = await runLauncher(missingPath);
	assert.equal(missing.status, 1, "a required gap is a nonzero exit");
	assert.match(missing.stdout, /missing node/, missing.stdout);

	const json = await runLauncher(missingPath, ["--json"]);
	assert.equal(json.status, 1, json.stderr);
	const parsed = JSON.parse(json.stdout) as DoctorReport;
	assert.equal(parsed.ok, false);
	assert.deepEqual(parsed.parts.filter((part) => !part.optional).map((part) => part.part), required);
	assert.equal(parsed.parts.find((part) => part.part === "git")?.ok, false);
});
