import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const installers = [
	{ file: "install.sh", command: "bash", args: [], stop: "configure_path" },
	{
		file: "install.ps1",
		command: "powershell.exe",
		args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"],
		stop: "Add-ToUserPath",
	},
];

/** Run the real installer through launcher creation, never changing the user's PATH or downloading tools. */
function fixture(t, installer) {
	const tmp = resolve(import.meta.dirname, "../.tmp");
	mkdirSync(tmp, { recursive: true });
	const root = mkdtempSync(join(tmp, "install-retry-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const remote = join(root, "origin");
	const dir = join(root, "custom location", "nekcode");
	const bin = join(root, "bin");
	const env = {
		PATH: process.env.PATH,
		HOME: root,
		USERPROFILE: root,
		LOCALAPPDATA: root,
		APPDATA: root,
		TMPDIR: root,
		TEMP: root,
		TMP: root,
		GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "file",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CEILING_DIRECTORIES: tmp,
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
		NEK_REPO_URL: pathToFileURL(remote).href,
		NEK_INSTALL_DIR: dir,
		NEK_BIN_DIR: bin,
		NEK_NODE_DIR: join(root, "node"),
		NEK_NODE_MIRROR: pathToFileURL(join(root, "no-downloads")).href,
		npm_config_offline: "true",
		npm_config_cache: join(root, "npm-cache"),
	};
	for (const name of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).trim();
	const source = readFileSync(new URL(installer.file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
	const stop = source.indexOf(`\n${installer.stop}\n`);
	assert.notEqual(stop, -1);
	const script = join(root, installer.file);
	writeFileSync(script, source.slice(0, stop + 1));
	function run(overrides = {}, expectFailure = false) {
		const result = spawnSync(installer.command, [...installer.args, script], {
			cwd: root,
			env: { ...env, ...overrides },
			encoding: "utf8",
			timeout: 45_000,
		});
		assert.ifError(result.error);
		const output = result.stdout + result.stderr;
		assert.equal(result.signal, null, output);
		if (expectFailure) assert.notEqual(result.status, 0, output);
		else assert.equal(result.status, 0, output);
		return output.replace(/\s+/gu, " "); // Windows PowerShell wraps diagnostics to the host's console width.
	}

	// One local workspace dependency exercises real npm ci with no registry or provider calls.
	mkdirSync(join(remote, "dep"), { recursive: true });
	const pkg = { name: "installer-fixture", version: "1.0.0", workspaces: ["dep"] };
	const dep = { name: "offline-dep", version: "1.0.0" };
	const files = {
		"package.json": { ...pkg, scripts: { "hydrate:model-data": "node hydrate.cjs" } },
		"dep/package.json": dep,
		"package-lock.json": {
			lockfileVersion: 3,
			packages: { "": pkg, dep, "node_modules/offline-dep": { resolved: "dep", link: true } },
		},
	};
	for (const [name, json] of Object.entries(files)) writeFileSync(join(remote, name), JSON.stringify(json));
	writeFileSync(
		join(remote, "hydrate.cjs"),
		'require("node:fs").mkdirSync("packages/ai/src/providers/data", { recursive: true });',
	);
	git(remote, "init", "-q", "-b", "nek");
	git(remote, "add", ".");
	git(remote, "commit", "-qm", "release");
	git(remote, "tag", "-a", "nek-v1.0.0", "-m", "stable");
	git(remote, "commit", "--allow-empty", "-qm", "ahead of stable");
	return { root, dir, remote, bin, env, git, run };
}

for (const installer of installers) {
	const options = { skip: installer.file.endsWith(".ps1") && process.platform !== "win32" };
	test(`${installer.file}: failed first checkout leaves the target empty and the same command retries`, options, (t) => {
		const { root, dir, remote, bin, git, run } = fixture(t, installer);
		mkdirSync(dir, { recursive: true });
		const hooks = join(root, "hooks");
		mkdirSync(hooks);
		const interrupt = "#!/bin/sh\necho 'interrupted checkout' >&2\nexit 1\n";
		writeFileSync(join(hooks, "post-checkout"), interrupt, { mode: 0o755 });
		const config = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks };
		assert.match(run(config, true), /interrupted checkout/);
		assert.deepEqual(readdirSync(dir), []);
		run();
		assert.equal(git(dir, "rev-parse", "HEAD"), git(remote, "rev-parse", "nek-v1.0.0^{commit}"));
		assert.equal(git(dir, "branch", "--show-current"), "");
		assert.ok(existsSync(join(bin, "nek")));
	});

	for (const channel of ["stable", "dev"]) {
		test(`${installer.file}: resumes a legacy --no-checkout clone on ${channel}`, options, (t) => {
			const { root, dir, env, remote, git, run } = fixture(t, installer);
			git(root, "clone", "-q", "--no-checkout", env.NEK_REPO_URL, dir);
			run({ NEK_CHANNEL: channel });
			assert.ok(existsSync(join(dir, "package.json")));
			const ref = channel === "stable" ? "nek-v1.0.0^{commit}" : "nek";
			assert.equal(git(dir, "rev-parse", "HEAD"), git(remote, "rev-parse", ref));
			if (channel === "dev") assert.equal(git(dir, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/nek");
		});
	}

	test(`${installer.file}: resumes a clone interrupted before any branch was fetched`, options, (t) => {
		const { root, dir, env, git, run } = fixture(t, installer);
		git(root, "init", "-q", "-b", "nek", dir);
		git(dir, "config", "remote.origin.url", env.NEK_REPO_URL);
		run({ NEK_CHANNEL: "dev" });
		assert.equal(git(dir, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/nek");
		assert.ok(existsSync(join(dir, "package.json")));
	});

	test(`${installer.file}: an npm launcher that cannot run is not accepted as a completed runtime`, options, (t) => {
		const { root, env, dir, run } = fixture(t, installer);
		const shim = join(root, "partial-runtime");
		mkdirSync(shim);
		writeFileSync(join(shim, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		writeFileSync(join(shim, "npm.cmd"), "@exit /b 1\r\n");
		// The fixture Node mirror is a nonexistent local directory, so no download can succeed.
		assert.match(run({ PATH: `${shim}${delimiter}${env.PATH}` }, true), /Installing Node\.js/);
		assert.ok(!existsSync(dir));
	});

	test(`${installer.file}: truncated preferences and an empty dependency stamp do not block retry`, options, (t) => {
		const { root, dir, env, bin, git, run } = fixture(t, installer);
		git(root, "clone", "-q", "--branch", "nek", env.NEK_REPO_URL, dir);
		const state = join(dir, ".nek-install-state.json");
		const stamp = join(dir, "node_modules", ".nek-lock");
		writeFileSync(state, '{"channel":');
		mkdirSync(join(dir, "node_modules"));
		writeFileSync(stamp, "");
		assert.match(run({ NEK_CHANNEL: "dev" }), /incomplete; using environment options and defaults/);
		assert.equal(readFileSync(stamp, "utf8").trim(), git(dir, "rev-parse", "HEAD:package-lock.json"));
		assert.equal(JSON.parse(readFileSync(state, "utf8")).channel, "dev");
		assert.match(run({ NEK_BIN_DIR: "" }), /Dependencies are up to date/);
		assert.equal(JSON.parse(readFileSync(state, "utf8")).binDir, bin);
	});

	test(`${installer.file}: retry preserves unrelated files, staged deletions and private commits`, options, (t) => {
		const { root, dir, env, git, run } = fixture(t, installer);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "mine"), "keep");
		assert.match(run({}, true), /not a git checkout/);
		assert.equal(readFileSync(join(dir, "mine"), "utf8"), "keep");
		rmSync(join(dir, "mine"));
		git(root, "clone", "-q", env.NEK_REPO_URL, dir);
		git(dir, "rm", "-qr", ".");
		const staged = git(dir, "diff", "--cached", "--name-status");
		assert.match(run({}, true), /has local changes/);
		assert.equal(git(dir, "diff", "--cached", "--name-status"), staged);
		git(dir, "commit", "-qm", "keep private commit");
		const head = git(dir, "rev-parse", "HEAD");
		assert.match(run({}, true), /has local commits/);
		assert.equal(git(dir, "rev-parse", "HEAD"), head);
	});
}
