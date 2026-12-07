// Prints Claude's messages from the newest Claude Code session for a folder as JSON:
// [{"prompt": ..., "text": ...}], oldest first.
// Runs under node on whichever machine the space lives on (the mod sends it with `node -e`),
// because session files easily exceed the 1 MiB herdr.readTextFile allows.
const fs = require("fs");
const os = require("os");
const path = require("path");

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text").map((b) => b.text).join("\n\n");
};

// A real prompt from the person, not a tool result or an injected reminder.
const isPrompt = (entry) => {
  if (entry.type !== "user" || entry.isMeta || entry.isSidechain) return false;
  const content = entry.message && entry.message.content;
  if (Array.isArray(content) && content.some((b) => b && b.type === "tool_result")) return false;
  const text = textOf(content).trim();
  return text.length > 0 && !text.startsWith("<");
};

// Every text message Claude wrote (each ● in the terminal), with the prompt it answers.
const replies = (file) => {
  const out = [];
  let prompt = "";
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (isPrompt(entry)) prompt = textOf(entry.message.content).trim();
    else if (entry.type === "assistant" && !entry.isSidechain) {
      const text = textOf(entry.message && entry.message.content).trim();
      if (text) out.push({ prompt, text });
    }
  }
  return out;
};

// Claude Code keeps a folder's sessions under ~/.claude/projects/<folder with every
// non-alphanumeric character replaced by "-">.
const claude = path.join(os.homedir(), ".claude");
const projectDir = (cwd) => path.join(claude, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
const [cwd, pid] = process.argv.slice(1);

// The session the terminal's claude process is in: Claude Code writes
// ~/.claude/sessions/<pid>.json with its current sessionId (updated on /clear and resume).
const ownSession = () => {
  if (!pid) return null;
  let session;
  try { session = JSON.parse(fs.readFileSync(path.join(claude, "sessions", `${pid}.json`), "utf8")); } catch { return null; }
  const name = `${session.sessionId}.jsonl`;
  const dirs = [projectDir(session.cwd || cwd)];
  try { dirs.push(...fs.readdirSync(path.join(claude, "projects")).map((d) => path.join(claude, "projects", d))); } catch {}
  return dirs.map((d) => path.join(d, name)).find((f) => fs.existsSync(f)) || null;
};

// Without a matching process, the folder's most recently written session.
const newestInFolder = () => {
  const dir = projectDir(cwd);
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f))
      .reduce((a, b) => (a && fs.statSync(a).mtimeMs >= fs.statSync(b).mtimeMs ? a : b), null);
  } catch { return null; }
};

const file = ownSession() || newestInFolder();
process.stdout.write(JSON.stringify(file ? replies(file) : null));
