import type { ChatLine } from "@/lib/irc/model.ts";

/** A message as the chat holds it, from Rowan unless `from` is given. */
export function chatLine(line: Partial<ChatLine> = {}): ChatLine {
  const { from = "example-rowan", account = from } = line;

  return {
    id: null,
    replyTo: null,
    progress: null,
    result: null,
    sentId: null,
    time: 0,
    kind: "message",
    text: "",
    own: false,
    mention: false,
    addressed: false,
    asks: [],
    ...line,
    from,
    account,
  };
}
