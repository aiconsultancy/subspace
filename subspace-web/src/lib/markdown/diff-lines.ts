export interface DiffLine {
  readonly start: number;
  readonly text: string;
  readonly kind: "file" | "hunk" | "added" | "removed" | "context" | "meta";
  readonly number?: number;
}

/** Git and unified diffs, including patches without file headers. */
export function diffLines(source: string, limit: number) {
  const rows: DiffLine[] = [];
  let old = 0;
  let next = 0;
  let remaining = 0;

  // Keep the terminating newline as part of the preceding line. This also
  // preserves a missing final newline in a patch from a checkout.
  for (const { 0: text, index: start } of source.matchAll(
    /[^\n]*\n|[^\n]+$/gu,
  )) {
    // A combined Git diff has one prefix column per parent.
    if (rows.length >= limit || /^(?:@@@|diff --(?:cc|combined) )/u.test(text))
      return null;

    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(text);

    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[3]);
      remaining = Number(hunk[2] ?? 1) + Number(hunk[4] ?? 1);
      rows.push({ start, text, kind: "hunk" });
    } else if (text.startsWith("diff --git ")) {
      remaining = 0;
      rows.push({ start, text, kind: "file" });
    } else if (remaining === 0 && /^(?:--- |\+\+\+ |index )/u.test(text)) {
      rows.push({ start, text, kind: "meta" });
    } else if (
      text.startsWith("+") ||
      text.startsWith("-") ||
      text.startsWith(" ") ||
      // Git's diff.suppressBlankEmpty omits the space on blank context lines.
      (remaining > 0 && (text === "\n" || text === "\r\n"))
    ) {
      let kind: DiffLine["kind"] = "context";

      if (text.startsWith("+")) kind = "added";

      if (text.startsWith("-")) kind = "removed";

      const number = kind === "removed" ? old : next;
      rows.push({
        start,
        text,
        kind,
        ...(remaining > 0 && Number.isSafeInteger(number) && { number }),
      });

      if (kind !== "added") old++;

      if (kind !== "removed") next++;
      remaining = Math.max(0, remaining - (kind === "context" ? 2 : 1));
    } else {
      rows.push({ start, text, kind: "meta" });
    }
  }

  return rows;
}
