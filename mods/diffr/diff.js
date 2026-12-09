// A file's diff lines, capped so one file's memory is bounded (rows are drawn
// lazily, one file at a time, so this does not bound the frame).
export const MAX_LINES = 20000;
// A file past the cap ends in a "\" row (shown, not commentable) saying how much is left out.
export const clip = (lines) => {
  const kept = lines.slice(0, MAX_LINES).map((l) => l.length > 4000 ? l.slice(0, 4000) + "… (line truncated)" : l);
  return lines.length > MAX_LINES ? [...kept, `\\ … ${lines.length - MAX_LINES} more lines not shown`] : kept;
};

/** Text safe to type into a terminal: newlines and tabs only, no escape or other control characters
 *  (diff lines, paths and PR titles come from other people). */
export const clean = (text) => text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
