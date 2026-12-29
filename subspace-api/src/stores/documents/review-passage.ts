import { Effect } from "effect";
import type { PassageInput } from "../../document-comments";
import { problem } from "../../problems";
import { passageContextLength, unixLines } from "../../validation";

export function locatePassage(
  text: string,
  input: Omit<typeof PassageInput.Type, "revisionNumber">,
) {
  return Effect.gen(function* () {
    const content = unixLines(text);
    const quote = unixLines(input.quote);
    const before = unixLines(input.before ?? "");
    const after = unixLines(input.after ?? "");
    const passage = before + quote + after;
    const found = content.indexOf(passage);
    if (found < 0)
      return yield* Effect.fail(problem(400, "The quoted passage is not in that revision."));
    if (content.includes(passage, found + 1))
      return yield* Effect.fail(
        problem(400, "The passage appears more than once. Send more of the text around it."),
      );
    const start = found + before.length;
    const end = start + quote.length;
    return {
      quote,
      // Counts characters, so that the cut never goes through one.
      before: Array.from(content.slice(0, start)).slice(-passageContextLength).join(""),
      after: Array.from(content.slice(end)).slice(0, passageContextLength).join(""),
    };
  });
}
