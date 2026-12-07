// Shows the Markdown file open in Neovim in a readable, proportional font, and reloads it
// whenever the file is saved. cmd-shift-v shows it in a pane beside the terminal and hides it again;
// the header's button zooms the pane to the whole tab and back. Up/down scrolls, Esc closes.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, ScrollHandle } from "gpui-base";
import { theme, focused, panes, spaces, exec, run, readTextFile, appHome, props, closeOverlay, nextCommand } from "herdr";

const MOD = "md-reader";
const POLL_MS = 1000;
const WAIT_MS = 250;
const WAIT_TRIES = 24;
const DOCK_WEIGHT = 0.8;
// A comfortable line length for reading, centered in the full-window dialog.
const TEXT_WIDTH = 760;

// The last file shown per machine, for when no Neovim has a Markdown file open.
const fileKey = (machine) => `file:${machine ?? "local"}`;
const stored = (key) => { try { return localStorage.getItem(key) ?? ""; } catch { return ""; } };
const store = (key, value) => { try { localStorage.setItem(key, value); } catch {} };

function iconButton(t, id, name, tip, act) {
  return div().id(id).flex_none().p(4).rounded(6).cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .tooltip(tip)
    .on_click((_e, cx) => { act(); cx.notify(); })
    .child(svg(`mods/${MOD}/icons/${name}.svg`).size(15).text_color(t.dim));
}

const column = () => v_flex().w_full().max_w(TEXT_WIDTH);

// The terminal the reader belongs to: the focused one, or, from the docked pane, one in its tab.
function hostPane() {
  const f = focused();
  const all = panes();
  return all.find((one) => one.pane === f?.pane && one.terminal) ?? all.find((one) => one.tab === f?.tab && one.terminal) ?? null;
}

// current.js runs where the space lives, so a remote space (ws18) asks its own Neovim.
async function readCurrent(cwd, machine, known, last) {
  const script = await readTextFile(`${appHome()}/mods/${MOD}/current.js`);
  const r = await exec("node", ["-e", script, cwd, known, last], { on: machine });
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

export default class MdReader extends View {
  init(_props, cx) {
    this.path = "";
    this.mtime = "";
    this.parts = [];
    this.version = 0;
    this.line = 0;
    this.message = "Lade…";
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    const host = hostPane();
    const space = spaces().find((s) => s.tabs?.some((t) => t.id === host?.tab)) ?? spaces().find((s) => s.id === focused()?.space);
    this.tab = host?.tab ?? focused()?.tab;
    this.cwd = host?.cwd ?? "";
    this.machine = space?.machine ?? null;
    // cmd-shift-v opens the overlay only to dock: the reader lives in a pane beside the terminal.
    if (props()?.overlay) { cx.spawn((cx) => this.dock(cx)); return; }
    cx.spawn((cx) => this.watch(cx));
    cx.spawn((cx) => this.commands(cx));
  }

  // pane.go onto the pane sends "focus".
  async commands(cx) {
    while (!this.closed) {
      if ((await nextCommand()) === "focus") { this.handle.focus(); cx.notify(); }
    }
  }

  // Polls the file's mtime and rereads it after a save.
  async watch(cx) {
    while (!this.closed) {
      await this.load().catch((e) => { this.message = `Fehler: ${e?.message ?? e}`; });
      cx.notify();
      await cx.sleep(POLL_MS);
    }
  }

  async load() {
    if (!this.cwd) { this.message = "Kein Terminal im Fokus."; return; }
    const current = await readCurrent(this.cwd, this.machine, this.path ? this.mtime : "", this.path || stored(fileKey(this.machine)));
    if (!current) {
      if (!this.path) this.message = "Keine Markdown-Datei in Neovim geöffnet und keine zuletzt gezeigte.";
      return;
    }
    if (current.path !== this.path) { this.line = 0; this.scroll.scroll_to_item(0); }
    this.path = current.path;
    store(fileKey(this.machine), this.path);
    this.mtime = current.mtime;
    if (current.text != null) {
      this.parts = splitParagraphs(current.text);
      this.version += 1;
      this.line = Math.min(this.line, Math.max(0, this.parts.length - 1));
    }
    this.message = this.parts.length ? "" : "Die Datei ist leer.";
  }

  // Scrolls by paragraph: each paragraph is a direct child of the scroll area.
  move(step) {
    this.line = Math.min(this.parts.length - 1, Math.max(0, this.line + step));
    this.scroll.scroll_to_item(this.line);
  }

  own() {
    // A docked copy may not get its pane id in props; there is at most one reader per tab.
    const mine = panes().filter((one) => one.mod === MOD);
    return mine.find((one) => one.pane === props()?.pane) ?? mine.find((one) => one.tab === this.tab) ?? null;
  }

  dismiss() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
    else if (this.own()) run("pane.close", { pane: this.own().pane });
  }

  // Opens a pane right of the terminal, or closes the one already there, and closes the overlay.
  async dock(cx) {
    const overlay = props()?.overlay;
    const host = hostPane();
    if (!host) return;
    const existing = panes().find((one) => one.tab === host.tab && one.mod === MOD);
    if (existing) run("pane.close", { pane: existing.pane });
    else {
      run("pane.split", { pane: host.pane, direction: "right", mod: MOD });
      for (let i = 0; i < WAIT_TRIES; i += 1) {
        const docked = panes().find((one) => one.tab === host.tab && one.mod === MOD);
        if (docked) {
          run("layout.resize", { id: host.pane, weight: 1 });
          run("layout.resize", { id: docked.pane, weight: DOCK_WEIGHT });
          break;
        }
        await cx.sleep(WAIT_MS);
      }
    }
    closeOverlay(overlay);
  }

  onKey(e, cx) {
    const { platform, control, alt } = e.modifiers ?? {};
    if (platform || control || alt) return;
    const keys = { up: () => this.move(-1), k: () => this.move(-1), down: () => this.move(1), j: () => this.move(1),
      escape: () => this.dismiss(), q: () => this.dismiss() };
    const act = keys[e.key];
    if (!act) return;
    act();
    cx.stop_propagation();
    cx.notify();
  }

  header(t) {
    const name = this.path.split(/[\\/]/).pop() || "Markdown";
    return v_flex().items_center().px(28).pt(22).pb(14).border_b_1().border_color(t.border)
      .child(column().gap(4)
        .child(h_flex().items_center().gap(8)
          .child(div().flex_1().min_w(0).text_size(13).font_semibold().text_color(t.dim).truncate().child(name))
          .child(this.sizeButton(t))
          .child(iconButton(t, "md-reader-close", "close", "Schließen", () => this.dismiss())))
        .when(Boolean(this.path), (el) => el.child(div().text_size(12).text_color(t.dim).truncate().child(this.path))));
  }

  // Zooms the docked pane to the whole tab, and back.
  sizeButton(t) {
    const own = this.own();
    const full = Boolean(own?.zoomed);
    return iconButton(t, "md-reader-size", full ? "minimize" : "maximize", full ? "Verkleinern" : "Maximieren",
      () => { if (own) run("pane.zoom", { pane: own.pane }); });
  }

  body(t) {
    if (this.message) return v_flex().flex_1().items_center().p(28).child(column().text_color(t.dim).child(this.message));
    return v_flex().id("md-reader-text").flex_1().min_h(0).items_center().overflow_y_scrollbar().track_scroll(this.scroll).px(28).py(24).gap(14)
      .children(this.parts.map((p, i) => column().child(TextView.markdown(`md-reader-${this.version}-${i}`, p).selectable(true))));
  }

  footer(t) {
    return v_flex().items_center().px(28).py(10).border_t_1().border_color(t.border).text_size(11).text_color(t.dim)
      .child(column().child("↑ ↓ scrollen   Esc schließen"));
  }

  render() {
    const t = theme();
    return v_flex().id("md-reader").track_focus(this.handle).size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .text_size(17).line_height(1.6)
      .on_mouse_down("left", () => this.handle.focus())
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.header(t))
      .child(this.body(t))
      .child(this.footer(t));
  }

  async close() {
    this.closed = true;
    this.scroll?.release();
  }
}
