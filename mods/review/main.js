import { View, div } from "gpui-kit";
import { nextCommand, notify, props } from "herdr";
import { openRequest, registerTab } from "./open.js";
import { Panel } from "./panel.js";
import { Review } from "./diff.js";

export default class ReviewMod extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    const p = props() ?? {};
    if (p.keys) {
      cx.spawn(async () => {
        for (;;) {
          const command = await nextCommand();
          try { await openRequest(command); }
          catch (err) { notify({ title: "Could not open pull request", body: String(err.message ?? err), level: "error" }); }
        }
      });
      return;
    }
    if (p.review?.url) registerTab(p.review, p.pane);
    this.part = p.review ? new Review(this, cx) : new Panel(this, cx);
    cx.spawn(async () => { for (;;) { if ((await nextCommand()) === "focus") this.handle.focus(); } });
  }

  render(cx) { return this.part ? this.part.render(cx) : div(); }
}
