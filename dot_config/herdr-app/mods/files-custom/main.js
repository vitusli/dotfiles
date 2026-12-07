// A lazy file browser for the focused pane's folder, with bounded read-only previews.
// Markdown files can be switched between their source and rendered text; their row's eye opens them rendered.
// An open Markdown file is reread every second, so saves (also by an agent, also remote) show at once.
// The pencil makes a (local, not truncated) file editable; Cmd/Ctrl+S or the disk saves it, refusing when the file changed meanwhile.
// "/" (or Cmd/Ctrl+F, when the host leaves it to us) in the rendered view searches it: only the paragraphs containing the text stay visible.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, Input, InputState } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, props } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const isMarkdown = (path) => /\.(md|markdown)$/i.test(path ?? "");

// Blank lines split paragraphs, except inside ``` fences.
function paragraphs(text) {
  const out = [];
  let block = [], fenced = false;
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

// Each paragraph is keyed by its content, so a reload rebuilds only what changed and the
// scroll position stays (a rebuilt view starts empty and would scroll back to the top).
function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (h * 33 + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.focus = cx.focus_handle();
    this.query = ""; this.searching = false;
    this.search = InputState.new({ placeholder: "Suchen…" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); cx.notify(); });
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    cx.timer.every(1000, cx => this.reloadIfChanged(cx));
  }

  reloadIfChanged(cx) {
    const path = this.file, context = this.context, root = this.root, on = this.on;
    if (!isMarkdown(path) || this.text === null || this.reloading || this.dirty || this.conflict || window()?.active === false) return;
    this.reloading = true;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (text === null || text === this.text || this.file !== path || !this.current(context)) return;
        this.text = text;
        this.code?.release();
        this.code = this.editorState(text, path);
        cx.notify();
      } catch {} finally { this.reloading = false; }
    });
  }

  openSearch(cx) {
    this.searching = true;
    cx.notify();
    cx.spawn(async cx => { await cx.sleep(30); this.search.focus(); });
  }

  closeSearch(cx) {
    this.searching = false; this.query = "";
    this.search.set_value("");
    this.focus.focus();
    cx.notify();
  }

  canEdit() {
    return this.code && this.text !== null && !this.on && this.text.length <= 400000;
  }

  save(cx, overwrite = false) {
    if (!this.editing || !this.dirty || this.saving) return;
    const path = this.file, context = this.context, value = this.code.value(), file = under(this.root, path);
    this.saving = true;
    cx.spawn(async cx => {
      try {
        const expected = overwrite ? await readTextFile(file) : this.text;
        await writeTextFile(file, value, expected);
        if (this.file !== path || !this.current(context)) return;
        this.text = value; this.dirty = this.code.value() !== value; this.conflict = false;
      } catch { if (this.file === path && this.current(context)) this.conflict = true; }
      finally { this.saving = false; cx.notify(); }
    });
  }

  // Throws the edits away and shows what is on disk now.
  discard(cx) {
    const path = this.file, context = this.context, root = this.root;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path));
        if (text === null || this.file !== path || !this.current(context)) return;
        this.text = text; this.dirty = false; this.conflict = false;
        this.code?.release();
        this.code = this.editorState(text, path);
      } catch {} finally { cx.notify(); }
    });
  }

  editorState(text, path) {
    const state = this.buildEditor(text, path);
    if (this.editing) state.on("change", (_e, cx) => {
      const dirty = state.value() !== this.text;
      if (dirty !== this.dirty) { this.dirty = dirty; cx.notify(); }
    });
    return state;
  }

  buildEditor(text, path) {
    const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
    return EditorState.new({ language: LANG[ext] ?? ext, readonly: !this.editing,
      value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null; this.text = null;
    this.editing = false; this.dirty = false; this.conflict = false;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        this.text = text;
        this.code = this.editorState(text, path);
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // Repeated paragraphs get their occurrence number, not their position, so an insert above keeps the rest.
  markdownBlocks() {
    const seen = new Map();
    const needle = this.searching ? this.query.trim().toLowerCase() : "";
    const blocks = [];
    for (const p of paragraphs(this.text)) {
      const h = hash(p), n = seen.get(h) ?? 0;
      seen.set(h, n + 1);
      if (needle && !p.toLowerCase().includes(needle)) continue;
      blocks.push(TextView.markdown(`files-md-${h}-${n}`, p).selectable(true));
    }
    this.hits = blocks.length;
    return blocks;
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { if (entry.dir) this.toggle(path, cx); else { this.preview = false; this.show(path, cx); } })
        .child(entry.dir ? svg(`mods/files-custom/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files-custom/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)))
        .when(!entry.dir && isMarkdown(entry.name), el => el.child(div().id(`file-preview-${path}`).flex_none().p(3).rounded(5).cursor_pointer().hover(s => s.bg(t.border))
          .tooltip("Vorschau")
          .on_click((_e, cx) => { cx.stop_propagation(); this.preview = true; this.show(path, cx); })
          .child(svg("mods/files-custom/eye.svg").size(14).text_color(t.dim)))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    const rendered = this.preview && isMarkdown(this.file) && this.text !== null;
    const blocks = rendered ? this.markdownBlocks() : null;
    return v_flex().id("files").size_full().track_focus(this.focus)
      .on_key_down((e, cx) => {
        if (this.editing && (e.keystroke === "cmd-s" || e.keystroke === "ctrl-s")) { cx.stop_propagation(); this.save(cx); return; }
        if (!rendered) return;
        if ((e.keystroke === "/" && !this.searching) || e.keystroke === "cmd-f" || e.keystroke === "ctrl-f") { cx.stop_propagation(); this.openSearch(cx); }
        else if (e.keystroke === "escape" && this.searching) { cx.stop_propagation(); this.closeSearch(cx); }
      }).min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(this.canEdit(), el => el.child(div().id("files-edit").flex_none().p(4).rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
          .tooltip(this.editing ? (this.dirty ? "Erst speichern" : "Bearbeiten beenden") : "Bearbeiten")
          .on_click((_e, cx) => {
            if (this.editing && this.dirty) return;
            this.editing = !this.editing; this.preview = false; this.conflict = false;
            this.code?.release(); this.code = this.editorState(this.text, this.file);
            cx.notify();
          })
          .child(svg("mods/files-custom/pencil.svg").size(13).text_color(this.editing ? t.accent : t.dim))))
        .when(this.editing && this.dirty, el => el.child(div().id("files-save").flex_none().p(4).rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
          .tooltip("Speichern (Cmd/Strg+S)")
          .on_click((_e, cx) => this.save(cx))
          .child(svg("mods/files-custom/save.svg").size(13).text_color(t.accent))))
        .when(rendered, el => el.child(div().id("files-search").flex_none().p(4).rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
          .tooltip("Suchen (/)")
          .on_click((_e, cx) => { if (this.searching) this.closeSearch(cx); else this.openSearch(cx); })
          .child(svg("mods/files-custom/search.svg").size(13).text_color(this.searching ? t.accent : t.dim))))
        .when(isMarkdown(this.file), el => el.child(div().id("files-preview").flex_none().p(4).rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
          .tooltip(this.preview ? "Quelltext" : "Vorschau")
          .on_click((_e, cx) => { this.preview = !this.preview; cx.notify(); })
          .child(svg(`mods/files-custom/${this.preview ? "code" : "eye"}.svg`).size(15).text_color(this.preview ? t.accent : t.dim)))))
      .when(this.editing && this.conflict, el => el.child(h_flex().flex_none().px(14).py(6).gap(10).items_center().border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1().min_w(0).text_color(t.blocked).child("Die Datei wurde inzwischen geändert."))
        .child(div().id("files-conflict-reload").flex_none().px(6).py(2).rounded(5).cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => this.discard(cx)).child("Neu laden"))
        .child(div().id("files-conflict-overwrite").flex_none().px(6).py(2).rounded(5).cursor_pointer().hover(s => s.bg(t.hover)).text_color(t.ansi1).on_click((_e, cx) => this.save(cx, true)).child("Überschreiben"))))
      .when(rendered && this.searching, el => el.child(h_flex().flex_none().px(14).py(6).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).child(Input.new(this.search)))
        .when(Boolean(this.query.trim()), el => el.child(div().flex_none().text_size(12).text_color(t.dim).child(`${this.hits ?? 0} Absätze`)))
        .child(div().id("files-search-close").flex_none().p(4).rounded(6).cursor_pointer().hover(s => s.bg(t.hover)).text_color(t.dim)
          .on_click((_e, cx) => this.closeSearch(cx)).child("✕"))))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => el.child(rendered
        ? v_flex().id("files-markdown").on_mouse_down("left", () => this.focus.focus()).flex_1().min_h(0).overflow_y_scrollbar().px(18).py(14).gap(10).text_size(14).line_height(1.6)
          .children(blocks)
        : this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
