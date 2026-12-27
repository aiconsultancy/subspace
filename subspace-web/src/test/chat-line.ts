import type { ChatLine } from "@/lib/irc/model.ts";

/** A message from Rowan, as the chat holds it, for tests of what reads lines. */
export function chatLine(line: Partial<ChatLine> = {}): ChatLine {
  const { from = "example-rowan", account = from } = line;

  return {
    id: null,
    replyTo: null,
    progress: null,
    result: null,
    time: 0,
    kind: "message",
    text: "",
    own: false,
    mention: false,
    addressed: false,
    ...line,
    from,
    account,
  };
}
