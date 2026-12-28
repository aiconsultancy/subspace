/** The Customer portal's one file: what customers wrote about in October. */
const encoder = new TextEncoder();

export function octoberMessages() {
  return encoder.encode(
    [
      "# What customers wrote about in October",
      "",
      "528 of the messages support got were about billing or usage: 24 on each working day.",
      "",
      "| They asked for | Messages |",
      "| --- | ---: |",
      "| A copy of an invoice | 243 |",
      "| Their usage, or when a limit resets | 97 |",
      "| Help with a card or a failed payment | 92 |",
      "| Another plan | 61 |",
      "| To cancel | 14 |",
      "| Something else | 21 |",
      "",
      "WEB-2 answers the first line, WEB-10 the second and WEB-3 the fourth.",
      "",
    ].join("\n"),
  );
}
