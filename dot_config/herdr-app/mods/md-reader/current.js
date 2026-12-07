// Prints the Markdown file open in a running Neovim as JSON: {"path", "mtime", "text"},
// or null. "text" is left out when the file's mtime equals the one passed in. Without a Markdown
// file in any Neovim it falls back to the last file shown, when that still exists.
// Runs under node on whichever machine the space lives on (the mod sends it with `node -e`).
// Asks every Neovim through its default server socket, preferring one working in the given folder.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const [cwd, known, last] = process.argv.slice(-3);

// Neovim listens on stdpath("run")/nvim.<pid>.0: $XDG_RUNTIME_DIR, else $TMPDIR/nvim.$USER/<random>;
// on Windows on the named pipe \\.\pipe\nvim.<pid>.0.
const PIPES = "\\\\.\\pipe\\";
const roots = [process.env.XDG_RUNTIME_DIR, `/run/user/${os.userInfo().uid}`, path.join(os.tmpdir(), `nvim.${os.userInfo().username}`)];
const sockets = (dir, depth) => {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.flatMap((name) => {
    const full = path.join(dir, name);
    if (/^nvim\.\d+\.\d+$/.test(name)) return [full];
    return depth > 0 && !name.includes(".") ? sockets(full, depth - 1) : [];
  });
};

const nvim = ["/opt/homebrew/bin/nvim", "/home/linuxbrew/.linuxbrew/bin/nvim", "/usr/local/bin/nvim", "/usr/bin/nvim",
  path.join(os.homedir(), ".local/bin/nvim")].find((p) => fs.existsSync(p)) || "nvim";

// --headless, or Windows' nvim answers with its TUI instead of the result.
const ask = (socket) => {
  try {
    const out = execFileSync(nvim, ["--headless", "--server", socket, "--remote-expr", 'json_encode([expand("%:p"), getcwd()])'],
      { timeout: 1000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const [file, dir] = JSON.parse(out);
    return /\.(md|markdown)$/i.test(file) ? { file, dir } : null;
  } catch { return null; }
};

const candidates = process.platform === "win32" ? sockets(PIPES, 0) : roots.filter(Boolean).flatMap((r) => sockets(r, 2));
const found = [...new Set(candidates)].map(ask).filter(Boolean);
// Compares C:\x, c:/x and /c/x alike.
const norm = (p) => (p || "").replace(/\\/g, "/").replace(/^\/([a-z])\//i, "$1:/").replace(/\/$/, "").toLowerCase();
const here = norm(cwd);
const pick = found.find((f) => norm(f.dir) === here) || found.find((f) => norm(f.file).startsWith(here + "/")) || found[0]
  || (last && fs.existsSync(last) ? { file: last } : null);
let result = null;
if (pick) {
  const mtime = String(fs.statSync(pick.file).mtimeMs);
  result = { path: pick.file, mtime };
  if (mtime !== known) result.text = fs.readFileSync(pick.file, "utf8");
}
process.stdout.write(JSON.stringify(result));
