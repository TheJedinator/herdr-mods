import { View } from "gpui-kit";
import { props, nextCommand } from "herdr";
import { Panel } from "./panel.js";
import { Review } from "./diff.js";

// PR review inside Herdr. Two roles by props:
//   props.review -> one pull request's review tab (diff.js)
//   otherwise    -> the right-side panel of PRs waiting on me (panel.js)
export default class ReviewMod extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    const p = props() ?? {};
    this.part = p.review ? new Review(this, cx) : new Panel(this, cx);
    cx.spawn(async () => { for (;;) { if ((await nextCommand()) === "focus") this.handle.focus(); } });
  }

  render(cx) { return this.part.render(cx); }
}
