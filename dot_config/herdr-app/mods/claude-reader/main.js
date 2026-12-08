// Shows Claude Code's messages from the focused terminal's folder in a readable,
// proportional font. Left/right steps through messages, up/down scrolls, Esc closes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextView, ScrollHandle } from "gpui-base";
import { theme, focused, spaces, terminals, exec, readTextFile, appHome, props, closeOverlay } from "herdr";

const FOCUS_DELAY_MS = 100;
// A comfortable line length for reading, centered in the full-window dialog.
const TEXT_WIDTH = 760;

const column = () => v_flex().w_full().max_w(TEXT_WIDTH);

// replies.js runs where the space lives, so a remote space (ws18) reads its own sessions.
// pid (the foreground process) or else shellPid (a claude below the terminal's shell) picks
// the session of the claude running in the terminal, not just any in its folder.
async function readReplies(cwd, pid, shellPid, machine) {
  const script = await readTextFile(`${appHome()}/mods/claude-reader/replies.js`);
  const r = await exec("node", ["-e", script, cwd, String(pid ?? ""), String(shellPid ?? "")], { on: machine });
  if (r.code) throw new Error(r.stderr?.trim() || `node exited ${r.code}`);
  return JSON.parse(r.stdout);
}

// Blank lines split paragraphs, except inside ``` fences.
function splitParagraphs(text) {
  const out = [];
  let block = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    if (!fenced && !line.trim()) {
      if (block.length) out.push(block.join("\n"));
      block = [];
    } else block.push(line);
  }
  if (block.length) out.push(block.join("\n"));
  return out;
}

export default class ClaudeReader extends View {
  init(_props, cx) {
    this.list = [];
    this.index = 0;
    this.line = 0;
    this.message = "Lade…";
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    cx.timer.after(FOCUS_DELAY_MS, () => this.handle.focus());
    cx.spawn(async (cx) => {
      await this.load().catch((e) => { this.message = `Fehler: ${e?.message ?? e}`; });
      cx.notify();
    });
  }

  async load() {
    const here = focused();
    if (!here?.cwd) { this.message = "Kein Terminal im Fokus."; return; }
    const machine = spaces().find((s) => s.id === here.space)?.machine ?? null;
    const terminal = terminals().find((t) => t.address === here.terminal);
    const list = await readReplies(here.cwd, terminal?.foreground?.pid, terminal?.pid, machine);
    if (!list) { this.message = `Keine Claude-Sitzung für ${here.cwd}.`; return; }
    this.list = list;
    this.index = Math.max(0, this.list.length - 1);
    this.message = this.list.length ? "" : "Noch keine Nachricht von Claude.";
  }

  go(step) {
    const next = Math.min(this.list.length - 1, Math.max(0, this.index + step));
    if (next === this.index) return;
    this.index = next;
    this.line = 0;
    this.scroll.scroll_to_item(0);
  }

  // Scrolls by paragraph: each paragraph is a direct child of the scroll area.
  move(step) {
    const count = this.paragraphs().length;
    this.line = Math.min(count - 1, Math.max(0, this.line + step));
    this.scroll.scroll_to_item(this.line);
  }

  paragraphs() {
    return splitParagraphs(this.list[this.index]?.text ?? "");
  }

  onKey(e, cx) {
    const { platform, control, alt } = e.modifiers ?? {};
    if (platform || control || alt) return;
    const keys = { left: () => this.go(-1), h: () => this.go(-1), right: () => this.go(1), l: () => this.go(1),
      up: () => this.move(-1), k: () => this.move(-1), down: () => this.move(1), j: () => this.move(1),
      escape: () => closeOverlay(props()?.overlay), q: () => closeOverlay(props()?.overlay) };
    const act = keys[e.key];
    if (!act) return;
    act();
    cx.stop_propagation();
    cx.notify();
  }

  header(t) {
    const reply = this.list[this.index];
    const where = this.list.length ? `${this.index + 1} / ${this.list.length}` : "";
    return v_flex().items_center().px(28).pt(22).pb(14).border_b_1().border_color(t.border)
      .child(column().gap(4)
        .child(h_flex().items_center()
          .child(div().flex_1().text_size(13).font_semibold().text_color(t.dim).child("Claude"))
          .child(div().text_size(12).text_color(t.dim).child(where)))
        .when(Boolean(reply?.prompt), (el) => el.child(div().text_size(13).text_color(t.dim).truncate().child(`› ${reply.prompt.split("\n")[0]}`))));
  }

  body(t) {
    if (this.message) return v_flex().flex_1().items_center().p(28).child(column().text_color(t.dim).child(this.message));
    const parts = this.paragraphs();
    return v_flex().id("claude-reader-text").flex_1().min_h(0).items_center().overflow_y_scrollbar().track_scroll(this.scroll).px(28).py(24).gap(14)
      .children(parts.map((p, i) => column().child(TextView.markdown(`claude-reader-${this.index}-${i}`, p).selectable(true))));
  }

  footer(t) {
    return v_flex().items_center().px(28).py(10).border_t_1().border_color(t.border).text_size(11).text_color(t.dim)
      .child(column().child("← → Nachricht wechseln   ↑ ↓ scrollen   Esc schließen"));
  }

  render() {
    const t = theme();
    return v_flex().id("claude-reader").track_focus(this.handle).size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .text_size(17).line_height(1.6)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.header(t))
      .child(this.body(t))
      .child(this.footer(t));
  }

  async close() {
    this.scroll?.release();
  }
}
