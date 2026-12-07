// Headless: opened by a key (mod.open:lazygit-launch), starts lazygit in a new
// tab where the focused pane is, and closes itself.
import { View, div } from "gpui-kit";
import { spaces, panes, run, props, closeOverlay } from "herdr";

export default class LazygitLaunch extends View {
  init() {
    const space = spaces().find(s => s.active);
    if (space) run("tab.new", { space: space.id, name: "lazygit", folder: panes().find(p => p.focused)?.cwd, argv: ["lazygit"] });
    closeOverlay(props().overlay);
  }
  render() { return div(); }
}
