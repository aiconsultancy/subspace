import type { Ref } from "react";
import type { MentionText } from "./text.ts";

export function MentionPaint({
  value,
  ref,
}: {
  readonly value: MentionText;
  readonly ref: Ref<HTMLDivElement>;
}) {
  const chunks = value.mentions.map((mention, index) => {
    const start = value.mentions[index - 1]?.to ?? 0;

    return (
      <span key={mention.from}>
        {value.text.slice(start, mention.from)}
        <mark className="mention-editor__name">
          {value.text.slice(mention.from, mention.to)}
        </mark>
      </span>
    );
  });

  return (
    <div ref={ref} className="mention-editor__paint" aria-hidden="true">
      {chunks}
      {value.text.slice(value.mentions.at(-1)?.to ?? 0)}
      {value.text.endsWith("\n") ? "\u200B" : null}
    </div>
  );
}
