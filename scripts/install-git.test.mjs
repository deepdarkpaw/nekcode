import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

/** Exercise only the prerequisite code. No real package manager, OS installer or network is used. */
function definitions(file, entry) {
	const text = readFileSync(new URL(file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
	const end = text.indexOf(`\n${entry}\n`);
	assert.notEqual(end, -1);
	return text.slice(0, end);
}
const bash = definitions("./install.sh", "check_prerequisites");
const ps = definitions("./install.ps1", "Test-Prerequisites");
const windowsOnly = { skip: process.platform !== "win32" };

function sandbox(t) {
	const tmp = resolve(import.meta.dirname, "../.tmp");
	mkdirSync(tmp, { recursive: true });
	const root = mkdtempSync(join(tmp, "git-bootstrap-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "shims"));
	return root;
}

function run(root, command, args, env, failure) {
	const result = spawnSync(command, args, { cwd: root, env, encoding: "utf8", timeout: 30_000 });
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	const output = `${result.stdout}${result.stderr}`.replace(/\s+/gu, " ");
	if (failure) assert.notEqual(result.status, 0, output);
	else assert.equal(result.status, 0, output);
	return output;
}

function runBash(root, body, failure = false) {
	const file = join(root, "bootstrap.sh");
	writeFileSync(file, `${bash}\nPATH="$PWD/shims"\nuname() { echo Linux; }\n` +
		`sudo() { [[ "$1" == -- ]]; shift; "$@"; }\n` +
		`git() { [[ -f ready ]] && echo 'git version fixture'; }\n` + body);
	return run(root, "bash", ["--noprofile", "--norc", file], { ...process.env, BASH_ENV: "", HOME: root }, failure);
}

for (const [manager, actions] of [
	["apt-get", ["update", "install -y --no-install-recommends git"]],
	["dnf", ["install -y git"]], ["yum", ["install -y git"]], ["apk", ["add --no-cache git"]],
	["pacman", ["-S --needed --noconfirm git"]], ["zypper", ["--non-interactive install git"]],
]) {
	test(`install.sh: bootstrap with ${manager}, then reuse Git in the same shell`, (t) => {
		const root = sandbox(t);
		runBash(root, `${manager}() { echo "$*" >> calls; if [[ "$*" == *git ]]; then : > ready; fi; }\n` +
			"ensure_git\ngit --version\nensure_git\n");
		assert.deepEqual(readFileSync(join(root, "calls"), "utf8").trim().split(/\r?\n/u), actions);
	});
}

test("install.sh: an apt failure stops before install; a false success does not pass verification", (t) => {
	const root = sandbox(t);
	assert.match(runBash(root, 'apt-get() { echo "$*" >> calls; return 7; }\nensure_git\n', true), /package installation failed/);
	assert.equal(readFileSync(join(root, "calls"), "utf8").trim(), "update");
	assert.match(runBash(root, "apk() { :; }\nensure_git\n", true), /still unavailable/);
	assert.match(runBash(root, "ensure_git\n", true), /No supported Linux package manager/);
});

test("install.sh: Homebrew Git is immediately available even if it was not previously on PATH", (t) => {
	const root = sandbox(t);
	mkdirSync(join(root, "prefix/bin"), { recursive: true });
	writeFileSync(join(root, "prefix/bin/git"), "#!/bin/sh\necho 'git version fixture'\n", { mode: 0o755 });
	runBash(root, `unset -f git\nuname() { echo Darwin; }\nbrew() {
		case "$*" in 'install git') echo installed >> calls ;; '--prefix git') echo "$PWD/prefix" ;; *) return 1 ;; esac
	}\nensure_git\ngit --version\nensure_git\n`);
	assert.equal(readFileSync(join(root, "calls"), "utf8").trim(), "installed");
});

test("install.sh: waits for the Apple Command Line Tools installation to finish", (t) => {
	const root = sandbox(t);
	runBash(root, `uname() { echo Darwin; }
		xcode-select() { case "$1" in --install) echo requested >> calls ;; -p) [[ -f ready ]] ;; esac; }
		sleep() { echo waited >> calls; : > ready; }
		ensure_git\ngit --version\nensure_git\n`);
	assert.deepEqual(readFileSync(join(root, "calls"), "utf8").trim().split(/\r?\n/u), ["requested", "waited"]);
});

function runPS(root, body, env = {}, failure = false) {
	const file = join(root, "bootstrap.ps1");
	writeFileSync(file, `${ps}\n$env:Path = "$env:LOCALAPPDATA\\shims;$env:SystemRoot\\System32"\n` +
		"function Get-GitInstallRoots { if ([IO.File]::Exists(\"$env:LOCALAPPDATA\\ready\")) { $env:FIXTURE_GIT } }\n" +
		"function Invoke-WebRequest($Uri,$OutFile,[switch]$UseBasicParsing) { [IO.File]::WriteAllText($OutFile,'not an installer'); Write-Host $Uri }\n" +
		"function Start-Process { throw 'unexpected installer execution' }\n" + body);
	return run(root, "powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
		...process.env, LOCALAPPDATA: root, USERPROFILE: root, NEK_INSTALL_DIR: root, TEMP: root, TMP: root, ...env,
	}, failure);
}

test("install.ps1: WinGet Git becomes usable for checkout without reopening PowerShell", windowsOnly, (t) => {
	const root = sandbox(t);
	let gitRoot = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
	while (!existsSync(join(gitRoot, "cmd/git.exe"))) {
		const parent = dirname(gitRoot);
		assert.notEqual(parent, gitRoot, "Git for Windows installation not found");
		gitRoot = parent;
	}
	writeFileSync(join(root, "shims/winget.cmd"), '@echo %*>>"%LOCALAPPDATA%\\calls"\r\n@echo done>"%LOCALAPPDATA%\\ready"\r\n');
	runPS(root, "Ensure-Git\nInvoke-Native git @('init','-q','checkout')\nEnsure-Git\n", { FIXTURE_GIT: gitRoot });
	assert.equal(readFileSync(join(root, "calls"), "utf8").trim(),
		"install --id Git.Git --exact --source winget --scope user --silent --accept-source-agreements --accept-package-agreements");
	assert.ok(existsSync(join(root, "checkout/.git/HEAD")));
});

test("install.ps1: WinGet failure or a missing binary does not silently run a second installer", windowsOnly, (t) => {
	const root = sandbox(t);
	const winget = join(root, "shims/winget.cmd");
	writeFileSync(winget, "@exit /b 3\r\n");
	assert.match(runPS(root, "Ensure-Git\n", {}, true), /exited with code 3/);
	writeFileSync(winget, "@exit /b 0\r\n");
	assert.match(runPS(root, "Ensure-Git\n", {}, true), /Git is still unavailable/);
});

test("install.ps1: without WinGet, select the native architecture and refuse an unverified download", windowsOnly, (t) => {
	const root = sandbox(t);
	for (const [arch, suffix] of [["AMD64", "64-bit"], ["ARM64", "arm64"]]) {
		const output = runPS(root, "Ensure-Git\n", { PROCESSOR_ARCHITECTURE: "x86", PROCESSOR_ARCHITEW6432: arch }, true);
		assert.ok(output.includes(`-${suffix}.exe`), output);
		assert.match(output, /SHA256 mismatch/);
		assert.doesNotMatch(output, /unexpected installer execution/);
	}
});
