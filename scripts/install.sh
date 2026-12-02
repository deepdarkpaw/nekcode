#!/usr/bin/env bash
# Source installer for Linux, macOS, and Git Bash. Options: NEK_INSTALL_DIR,
# NEK_BIN_DIR, NEK_REPO_URL, NEK_BRANCH, NEK_CHANNEL, NEK_SKIP_TOOLS, NEK_INSTALL_BUN,
# NEK_NODE_DIR, NEK_NODE_MIRROR, NEK_NODE_VERSION.
set -euo pipefail

REPO_URL="${NEK_REPO_URL:-https://github.com/deepdarkpaw/nekcode.git}"
INSTALL_DIR="${NEK_INSTALL_DIR:-$HOME/.local/share/nekcode}"
STATE_FILE="$INSTALL_DIR/.nek-install-state.json"
MIN_NODE="22.19.0"
AUTO_NODE_VERSION="${NEK_NODE_VERSION:-22.19.0}"
NODE_DIST_URL="${NEK_NODE_MIRROR:-https://nodejs.org/dist}"
NODE_INSTALL_DIR="${NEK_NODE_DIR:-$HOME/.nek/node}"
RESOLVER="packages/coding-agent/src/experimental/source-resolver.ts"

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }
require_command() { command -v "$1" >/dev/null 2>&1 || fail "$1 is required. $2"; }

is_node_valid() {
	local cmd="$1"
	command -v "$cmd" >/dev/null 2>&1 || return 1
	"$cmd" -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=19)?0:1)' 2>/dev/null
}

download_file() {
	local url="$1" dest="$2"
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL "$url" -o "$dest"
	elif command -v wget >/dev/null 2>&1; then
		wget -qO "$dest" "$url"
	else
		fail "curl or wget is required to download Node.js."
	fi
}

detect_platform() {
	local u
	u="$(uname -s)"
	case "$u" in
		Linux*)  echo "linux" ;;
		Darwin*) echo "darwin" ;;
		CYGWIN*|MINGW*|MSYS*) echo "win" ;;
		*) fail "Unsupported operating system: $u" ;;
	esac
}

detect_arch() {
	local m
	m="$(uname -m)"
	case "$m" in
		x86_64|amd64) echo "x64" ;;
		arm64|aarch64) echo "arm64" ;;
		armv7l|armv7|arm) echo "armv7l" ;;
		*) fail "Unsupported architecture: $m" ;;
	esac
}

install_node() {
	step "Installing Node.js $AUTO_NODE_VERSION into $NODE_INSTALL_DIR"
	local os arch pkg_name url tmp_dir
	os="$(detect_platform)"
	arch="$(detect_arch)"

	mkdir -p "$NODE_INSTALL_DIR"
	tmp_dir="$(mktemp -d 2>/dev/null || mktemp -d -t 'nek-node')"

	if [ "$os" = "win" ]; then
		pkg_name="node-v${AUTO_NODE_VERSION}-win-${arch}.zip"
		url="${NODE_DIST_URL%/}/v${AUTO_NODE_VERSION}/${pkg_name}"
		download_file "$url" "$tmp_dir/$pkg_name"
		if command -v unzip >/dev/null 2>&1; then
			unzip -q -o "$tmp_dir/$pkg_name" -d "$tmp_dir/extracted"
		else
			fail "unzip is required to extract Node.js on Windows/Git Bash."
		fi
		cp -rf "$tmp_dir/extracted/node-v${AUTO_NODE_VERSION}-win-${arch}"/* "$NODE_INSTALL_DIR/"
	else
		pkg_name="node-v${AUTO_NODE_VERSION}-${os}-${arch}.tar.gz"
		url="${NODE_DIST_URL%/}/v${AUTO_NODE_VERSION}/${pkg_name}"
		download_file "$url" "$tmp_dir/$pkg_name"
		tar -xzf "$tmp_dir/$pkg_name" --strip-components=1 -C "$NODE_INSTALL_DIR"
	fi
	rm -rf "$tmp_dir"
}

ensure_node() {
	if is_node_valid node && npm --version >/dev/null 2>&1; then
		return 0
	fi

	local candidate_node="$NODE_INSTALL_DIR/bin/node"
	local candidate_npm="$NODE_INSTALL_DIR/bin/npm"
	if [ -f "$NODE_INSTALL_DIR/node.exe" ]; then
		candidate_node="$NODE_INSTALL_DIR/node.exe"
		candidate_npm="$NODE_INSTALL_DIR/npm"
	fi

	# An interrupted extraction can leave an npm launcher without its JS modules.
	local node_bin="${candidate_node%/*}"
	if is_node_valid "$candidate_node" && PATH="$node_bin:$PATH" "$candidate_npm" --version >/dev/null 2>&1; then
		export PATH="$node_bin:$PATH"
		return 0
	fi

	install_node

	if [ -d "$NODE_INSTALL_DIR/bin" ]; then
		export PATH="$NODE_INSTALL_DIR/bin:$PATH"
	else
		export PATH="$NODE_INSTALL_DIR:$PATH"
	fi

	if ! is_node_valid node || ! npm --version >/dev/null 2>&1; then
		fail "Node.js $MIN_NODE or newer is required, and automated installation failed. Install it manually: https://nodejs.org/"
	fi
}

# Elevate only the system package-manager command, never the nek installer itself.
run_as_root() {
	if (( EUID == 0 )); then "$@" </dev/null
	elif command -v sudo >/dev/null 2>&1; then sudo -- "$@" </dev/null
	else fail "Installing Git needs root privileges. Ask an administrator to install git, then rerun this command."; fi
}

install_linux_git() {
	if command -v apt-get >/dev/null 2>&1; then
		run_as_root apt-get update && run_as_root apt-get install -y --no-install-recommends git
	elif command -v dnf >/dev/null 2>&1; then run_as_root dnf install -y git
	elif command -v yum >/dev/null 2>&1; then run_as_root yum install -y git
	elif command -v apk >/dev/null 2>&1; then run_as_root apk add --no-cache git
	elif command -v pacman >/dev/null 2>&1; then run_as_root pacman -S --needed --noconfirm git
	elif command -v zypper >/dev/null 2>&1; then run_as_root zypper --non-interactive install git
	else fail "No supported Linux package manager found. Install git with your distribution's package manager and rerun."; fi
}

install_macos_git() {
	if command -v brew >/dev/null 2>&1; then
		brew install git </dev/null
		local prefix
		prefix="$(brew --prefix git)"
		export PATH="$prefix/bin:$PATH"
	else
		step "Approve the Apple Command Line Tools installer; nek will continue when Git is ready"
		xcode-select --install || fail "Cannot start Command Line Tools. Finish installing them (or install Git with Homebrew), then rerun."
		local deadline=$((SECONDS + 900))
		until xcode-select -p >/dev/null 2>&1 && git --version >/dev/null 2>&1; do
			(( SECONDS < deadline )) || fail "Command Line Tools are not ready. Finish the Apple installer and rerun."
			sleep 5
		done
	fi
}

# Git Bash normally brings its own Git. Also handle MSYS shells started before Git joined PATH.
enable_windows_git() {
	local dir
	for dir in "${LOCALAPPDATA:-}/Programs/Git/cmd" "${ProgramW6432:-}/Git/cmd" "${ProgramFiles:-}/Git/cmd"; do
		if [ -x "$dir/git.exe" ] && "$dir/git.exe" --version >/dev/null 2>&1; then
			export PATH="$(cygpath -u "$dir"):$PATH"; return 0
		fi
	done
	return 1
}

ensure_git() {
	local os
	os="$(detect_platform)"
	# On a fresh Mac /usr/bin/git is a stub that launches a GUI even for --version.
	if [ "$os" != darwin ] || [ "$(command -v git || true)" != /usr/bin/git ] || xcode-select -p >/dev/null 2>&1; then
		if git --version >/dev/null 2>&1; then return 0; fi
	fi
	step "Installing Git"
	case "$os" in
		linux) install_linux_git || fail "Git package installation failed. Fix the package-manager error above and rerun." ;;
		darwin) install_macos_git ;;
		win)
			if enable_windows_git; then return 0; fi
			if command -v pacman >/dev/null 2>&1; then pacman -S --needed --noconfirm git </dev/null
			else
				require_command winget.exe "Use the PowerShell nek installer on Windows without WinGet."
				winget.exe install --id Git.Git --exact --source winget --scope user --silent --accept-source-agreements --accept-package-agreements </dev/null
				enable_windows_git || git --version >/dev/null 2>&1 || fail "Git for Windows was not found after WinGet finished. Use the PowerShell nek installer."
			fi ;;
	esac
	hash -r
	git --version || fail "Git is still unavailable after installation. Fix PATH and rerun the same installer."
}

check_prerequisites() {
	step "Checking prerequisites"
	ensure_git
	ensure_node
}

read_state() {
	local saved_bin="" saved_channel="" saved_branch="" saved_skip="0" saved_bun="0" saved_node=""
	if [ -f "$STATE_FILE" ]; then
		local key
		for key in saved_bin saved_channel saved_branch saved_skip saved_bun saved_node; do
			IFS= read -r -d '' "$key" || fail "Cannot read installer preferences from $STATE_FILE"
		done < <(node -e '
const raw = require("node:fs").readFileSync(process.argv[1], "utf8");
let s;
try { s = JSON.parse(raw); } catch { console.error(`Warning: ${process.argv[1]} is incomplete; using environment options and defaults.`); }
for (const value of [s?.binDir, s?.channel, s?.branch, s?.skipTools ? "1" : "0", s?.installBun ? "1" : "0", s?.nodeDir]) {
 process.stdout.write((value || "") + "\0");
}' "$STATE_FILE")
	fi
	BIN_DIR="${NEK_BIN_DIR:-${saved_bin:-$HOME/.local/bin}}"
	CHANNEL="${NEK_CHANNEL:-${saved_channel:-stable}}"
	BRANCH="${NEK_BRANCH:-${saved_branch:-nek}}"
	SKIP_TOOLS="${NEK_SKIP_TOOLS:-$saved_skip}"
	INSTALL_BUN="${NEK_INSTALL_BUN:-$saved_bun}"
	NODE_INSTALL_DIR="${NEK_NODE_DIR:-${saved_node:-$NODE_INSTALL_DIR}}"
	INSTALL_DIR="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$INSTALL_DIR")"
	if command -v cygpath >/dev/null 2>&1; then INSTALL_DIR="$(cygpath -u "$INSTALL_DIR")"; fi
	BIN_DIR="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$BIN_DIR")"
	NODE_INSTALL_DIR="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$NODE_INSTALL_DIR")"
	STATE_FILE="$INSTALL_DIR/.nek-install-state.json"
	case "$CHANNEL" in stable|dev) ;; *) fail "NEK_CHANNEL must be stable or dev." ;; esac
}

# Publish only a fully checked-out tree. A killed clone must not look like an installed copy on retry.
clone_source() (
	local remote="$1" target="$2" stage
	step "Cloning $remote ($target) into $INSTALL_DIR"
	mkdir -p "$(dirname "$INSTALL_DIR")"
	stage="$(mktemp -d "${INSTALL_DIR}.clone.XXXXXXXX")"
	trap 'rm -rf -- "$stage"' EXIT
	if [ "$CHANNEL" = stable ]; then
		# Cloning an annotated tag with --branch warns that the tag object "is not a commit".
		git clone --no-checkout "$remote" "$stage/source"
		git -C "$stage/source" checkout -q --detach "$target"
	else
		git clone --branch "$target" "$remote" "$stage/source"
		git -C "$stage/source" branch --set-upstream-to="origin/$target" "$target"
	fi
	# POSIX rename replaces an empty directory atomically; Windows needs an empty-only rmdir first.
	node -e '
const fs = require("node:fs");
const [src, dest] = process.argv.slice(1);
if (fs.existsSync(dest)) {
 const st = fs.lstatSync(dest);
 if (!st.isDirectory()) throw new Error(`Not a directory: ${dest}`);
 if (process.platform === "win32") fs.rmdirSync(dest);
 else fs.chmodSync(src, st.mode & 0o7777);
}
fs.renameSync(src, dest);' "$stage/source" "$INSTALL_DIR"
)

# Older installers cloned --no-checkout into the final path. With no index, Git reports
# every file as a staged deletion. Only resume an empty worktree with no private branch tip.
is_pending_checkout() {
	[ -d "$INSTALL_DIR/.git" ] && [ ! -L "$INSTALL_DIR/.git" ] && [ ! -e "$INSTALL_DIR/.git/index" ] &&
		[ "$(ls -A "$INSTALL_DIR")" = .git ] && [ "$1" = "$(git -C "$INSTALL_DIR" ls-remote --get-url "$REPO_URL")" ] || return 1
	! git -C "$INSTALL_DIR" rev-parse --verify --quiet HEAD >/dev/null ||
		git -C "$INSTALL_DIR" merge-base --is-ancestor HEAD '@{upstream}' 2>/dev/null
}

sync_source() {
	local remote="$REPO_URL" target="$BRANCH" fresh=0 pending=0 release_head="" current_branch="" changes
	if [ -e "$INSTALL_DIR/.git" ]; then
		# Don't let git -C discover an enclosing repo if this .git is incomplete.
		git rev-parse --resolve-git-dir "$INSTALL_DIR/.git" >/dev/null || fail "$INSTALL_DIR has invalid Git metadata. Set NEK_INSTALL_DIR to another path."
		remote="$(git -C "$INSTALL_DIR" remote get-url origin)"
		if is_pending_checkout "$remote"; then
			step "Resuming initial checkout in $INSTALL_DIR ($CHANNEL)"
			pending=1
			# clone can be stopped after recording origin.url but before writing its fetch refspec.
			if ! git -C "$INSTALL_DIR" config --get remote.origin.fetch >/dev/null; then
				git -C "$INSTALL_DIR" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
			fi
		else
			step "Updating $INSTALL_DIR ($CHANNEL)"
			changes="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no)"
			[ -z "$changes" ] || fail "$INSTALL_DIR has local changes. Commit or discard them before updating."
		fi
	elif [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR")" ]; then
		fail "$INSTALL_DIR exists and is not a git checkout. Set NEK_INSTALL_DIR to another path."
	else
		fresh=1
	fi
	if [ "$CHANNEL" = stable ]; then
		target="$(git ls-remote --tags --refs "$remote" 'refs/tags/nek-v*' | node -e '
let text="";
process.stdin.on("data", c => text += c);
process.stdin.on("end", () => {
 const versions = text.split(/\r?\n/).map(line => line.trim().split(/\s+/).at(-1)?.replace("refs/tags/", ""))
  .map(tag => ({ tag, match: /^nek-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(tag || "") }))
  .filter(v => v.match && !v.match[4] && v.match.slice(1,4).every(n => Number.isSafeInteger(Number(n))))
  .map(v => ({ tag: v.tag, core: v.match.slice(1,4).map(Number), pre: v.match[4]?.split(".") || [] }));
 const compare = (a,b) => {
  for (let i=0;i<3;i++) if (a.core[i]!==b.core[i]) return a.core[i]-b.core[i];
  if (!a.pre.length || !b.pre.length) return !a.pre.length ? (!b.pre.length ? 0 : 1) : -1;
  for (let i=0;i<Math.max(a.pre.length,b.pre.length);i++) {
   const x=a.pre[i],y=b.pre[i]; if(x===y)continue; if(x===undefined)return -1;if(y===undefined)return 1;
   const xn=/^\d+$/.test(x),yn=/^\d+$/.test(y);if(xn&&yn)return BigInt(x)<BigInt(y)?-1:1;if(xn!==yn)return xn?-1:1;return x<y?-1:1;
  } return 0;
 };
 versions.sort((a,b)=>compare(b,a)); process.stdout.write(versions[0]?.tag || "");
});
')"
		[ -n "$target" ] || fail "No nek-v* stable release tags found. Use NEK_CHANNEL=dev to track $BRANCH."
	fi
	if [ "$fresh" = 1 ]; then
		clone_source "$remote" "$target"
	else
		if [ "$(git -C "$INSTALL_DIR" rev-parse --is-shallow-repository)" = true ]; then
			git -C "$INSTALL_DIR" fetch --unshallow origin
		fi
		git -C "$INSTALL_DIR" fetch origin "$target"
		if [ "$pending" = 0 ]; then
			current_branch="$(git -C "$INSTALL_DIR" symbolic-ref --quiet --short HEAD || true)"
			if [ -z "$current_branch" ]; then
				release_head="$(git -C "$INSTALL_DIR" tag --points-at HEAD --list 'nek-v*' | grep -E '^nek-v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$' || true)"
			fi
			if [ -z "$release_head" ] && ! git -C "$INSTALL_DIR" merge-base --is-ancestor HEAD FETCH_HEAD; then
				fail "Update refused: HEAD has local commits or diverges from $target. No local branch was moved."
			fi
		fi
		if [ "$CHANNEL" = stable ]; then
			git -C "$INSTALL_DIR" checkout -q --detach FETCH_HEAD
		elif git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/heads/$BRANCH"; then
			git -C "$INSTALL_DIR" merge-base --is-ancestor "$BRANCH" FETCH_HEAD ||
				fail "Update refused: local branch $BRANCH has local commits."
			git -C "$INSTALL_DIR" checkout -q "$BRANCH"
			git -C "$INSTALL_DIR" merge --ff-only FETCH_HEAD
		else
			git -C "$INSTALL_DIR" checkout -q -b "$BRANCH" FETCH_HEAD
		fi
		if [ "$CHANNEL" = dev ]; then
			git -C "$INSTALL_DIR" branch --set-upstream-to="origin/$BRANCH" "$BRANCH"
		fi
	fi
	echo "at $(git -C "$INSTALL_DIR" log -1 --format='%h %s')"
}

install_dependencies() {
	local stamp="$INSTALL_DIR/node_modules/.nek-lock" lock saved=""
	lock="$(git -C "$INSTALL_DIR" rev-parse HEAD:package-lock.json)"
	[ ! -f "$stamp" ] || read -r saved < "$stamp" || true
	if [ "$saved" = "$lock" ]; then step "Dependencies are up to date"; return; fi
	step "Installing dependencies (npm ci)"
	(cd "$INSTALL_DIR" && npm ci --ignore-scripts --no-audit --no-fund)
	printf '%s\n' "$lock" > "$stamp"
}

hydrate_model_data() {
	step "Generating the built-in model catalog"
	local output
	if ! output="$(cd "$INSTALL_DIR" && npm run --silent hydrate:model-data 2>&1)"; then
		printf '%s\n' "$output" >&2
		fail "model catalog generation failed; check the network and run again"
	fi
	[ -d "$INSTALL_DIR/packages/ai/src/providers/data" ] || fail "model catalog was not generated"
}

write_launcher() {
	step "Installing the nek command into $BIN_DIR"
	mkdir -p "$BIN_DIR"
	local root resolver
	root="$(cd "$INSTALL_DIR" && pwd)"
	command -v cygpath >/dev/null 2>&1 && root="$(cygpath -m "$root")"
	resolver="$(node -e 'process.stdout.write(require("url").pathToFileURL(require("path").resolve(process.argv[1])).href)' "$root/$RESOLVER")"
	cat << 'EOF' > "$BIN_DIR/nek"
#!/usr/bin/env bash
NODE_CMD="node"
if ! command -v "$NODE_CMD" >/dev/null 2>&1 || ! "$NODE_CMD" -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=19)?0:1)' 2>/dev/null; then
EOF
	printf '\tif [ -x %q ]; then\n\t\tNODE_CMD=%q\n' "$NODE_INSTALL_DIR/bin/node" "$NODE_INSTALL_DIR/bin/node" >> "$BIN_DIR/nek"
	printf '\telif [ -x %q ]; then\n\t\tNODE_CMD=%q\n' "$NODE_INSTALL_DIR/node.exe" "$NODE_INSTALL_DIR/node.exe" >> "$BIN_DIR/nek"
	cat << EOF >> "$BIN_DIR/nek"
	fi
fi
exec "\$NODE_CMD" --import "$resolver" "$root/packages/coding-agent/src/cli.ts" "\$@"
EOF
	chmod +x "$BIN_DIR/nek"

	if [ -x "$NODE_INSTALL_DIR/bin/node" ]; then
		[ -e "$BIN_DIR/node" ] || ln -sf "$NODE_INSTALL_DIR/bin/node" "$BIN_DIR/node" || true
		[ -e "$BIN_DIR/npm" ] || ln -sf "$NODE_INSTALL_DIR/bin/npm" "$BIN_DIR/npm" || true
		[ -e "$BIN_DIR/npx" ] || ln -sf "$NODE_INSTALL_DIR/bin/npx" "$BIN_DIR/npx" || true
	fi

	node -e '
const fs = require("node:fs");
const [file, binDir, channel, branch, skip, bun, nodeDir] = process.argv.slice(1);
const tmp = `${file}.${require("node:crypto").randomUUID()}.tmp`;
fs.writeFileSync(tmp, JSON.stringify({binDir, channel, branch, skipTools: skip === "1", installBun: bun === "1", nodeDir}, null, 2) + "\n", {flag: "wx"});
try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, {force: true}); }' "$STATE_FILE" "$BIN_DIR" "$CHANNEL" "$BRANCH" "$SKIP_TOOLS" "$INSTALL_BUN" "$NODE_INSTALL_DIR"
}

setup_tools() {
	[ "$SKIP_TOOLS" != 1 ] || return 0
	step "Setting up fd, rg, ast-grep"
	(cd "$INSTALL_DIR" && node --import "./$RESOLVER" scripts/setup-tools.ts) || fail "search tool setup failed; install the listed tools and rerun"
}

install_bun() {
	[ "$INSTALL_BUN" = 1 ] || return 0
	command -v bun >/dev/null 2>&1 && return
	step "Installing Bun for the optional OpenTUI frontend"
	require_command curl "Install curl with your package manager."
	curl -fsSL https://bun.sh/install | bash
}

configure_path() {
	step "Configuring PATH environment variable"
	local path_line="export PATH=\"$BIN_DIR:\$PATH\""
	local target_files=()

	# If /usr/local/bin exists and is writable (common for root), link nek there for instant access
	if [ -d "/usr/local/bin" ] && [ -w "/usr/local/bin" ] && [ "$BIN_DIR" != "/usr/local/bin" ]; then
		ln -sf "$BIN_DIR/nek" /usr/local/bin/nek 2>/dev/null || true
		if [ -x "$NODE_INSTALL_DIR/bin/node" ] && [ ! -e "/usr/local/bin/node" ]; then
			ln -sf "$NODE_INSTALL_DIR/bin/node" /usr/local/bin/node 2>/dev/null || true
			ln -sf "$NODE_INSTALL_DIR/bin/npm" /usr/local/bin/npm 2>/dev/null || true
			ln -sf "$NODE_INSTALL_DIR/bin/npx" /usr/local/bin/npx 2>/dev/null || true
		fi
	fi

	# Target shell profiles for automatic PATH setup
	target_files+=("$HOME/.bashrc")
	if [ -f "$HOME/.bash_profile" ]; then
		target_files+=("$HOME/.bash_profile")
	else
		target_files+=("$HOME/.profile")
	fi
	if [ -f "$HOME/.zshrc" ] || [ "$(basename "${SHELL:-}")" = "zsh" ]; then
		target_files+=("$HOME/.zshrc")
	fi

	for file in "${target_files[@]}"; do
		if [ -f "$file" ]; then
			if ! grep -qsF "$BIN_DIR" "$file" 2>/dev/null; then
				printf '\n# Added by nekcode installer\n%s\n' "$path_line" >> "$file"
				echo "Added $BIN_DIR to PATH in $file"
			fi
		else
			printf '# Added by nekcode installer\n%s\n' "$path_line" > "$file"
			echo "Created $file with $BIN_DIR in PATH"
		fi
	done
}

check_prerequisites
read_state
sync_source
install_dependencies
hydrate_model_data
write_launcher
configure_path
setup_tools
install_bun
step "Done: $("$BIN_DIR/nek" --version)"
echo "Update later with 'nek update'. Channel: $CHANNEL."
echo ""
echo "PATH has been configured in your shell profile (~/.bashrc)."
if command -v nek >/dev/null 2>&1; then
	echo "nek is ready! Run: nek"
else
	echo "To run nek in your current shell without restarting:"
	echo "  source ~/.bashrc   # or: export PATH=\"$BIN_DIR:\$PATH\""
fi
