import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The layout of a managed pi install as the app looks for it, written for tests without importing the
 * production lookup in `server/child/pi-cli.ts`: a test that staged pi through that import would only
 * ever prove the finder agrees with itself. The stub body stays with the suite that owns it; only the
 * folders, the `current-version` file and the CommonJS manifest are shared, so a stub that `require`s
 * is read as CommonJS whatever folder the install root was made in.
 */
export function writeManagedPi(root: string, body: string, version = "0.0.0-test") {
	const packageDir = join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
	const bundle = join(packageDir, "dist", "bundle");
	const cli = join(bundle, "cli.js");
	mkdirSync(bundle, { recursive: true });
	writeFileSync(join(root, "current-version"), `${version}\n`);
	writeFileSync(join(packageDir, "package.json"), `${JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "commonjs" })}\n`);
	writeFileSync(cli, body);
	// A stub that was not written would leave the app falling back to a real `pi` on PATH, which is
	// the one thing a test may not start.
	assert.ok(existsSync(cli), `the stub pi was not written to ${cli}`);
	return { root, bundle, packageDir, cli };
}
