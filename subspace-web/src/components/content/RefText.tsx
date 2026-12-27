import { useMemo } from "react";

import { useLiveRefs, useRefPattern } from "@/integrations/refs/queries.ts";
import { REF_GROUP_CLASS } from "@/lib/refs/ref-dom.ts";
import { tokeniseRefs } from "@/lib/refs/ref-tokens.ts";

import { RefMark } from "./RefMark.tsx";

export interface RefTextProps {
  /** Plain text that may contain keys. */
  readonly text: string;
}

/**
 * Plain text with its keys and pull requests shown as reference
 * tiles, for titles, choices and activity lines. Only keys of projects the
 * reader can see are recognised, and only keys that resolve become tiles;
 * the rest stays text. A key and the punctuation touching it never wrap
 * apart, except for a pull request, which can be wider than a phone.
 */
export function RefText({ text }: RefTextProps) {
  const pattern = useRefPattern();
  const tokens = useMemo(() => tokeniseRefs(text, pattern), [text, pattern]);

  const projectKeys = useMemo(
    () =>
      tokens.flatMap((token) =>
        token.type === "ref" && token.ref.kind === "issue"
          ? [token.ref.projectKey]
          : [],
      ),
    [tokens],
  );

  useLiveRefs(projectKeys);

  return (
    <span>
      {tokens.map((token) => {
        if (token.type === "text") return token.text;

        const { ref } = token;

        return (
          <span
            key={ref.index}
            className={ref.kind === "pullRequest" ? undefined : REF_GROUP_CLASS}
          >
            {token.before}
            <RefMark
              kind={ref.kind}
              refKey={ref.key}
              label={ref.label}
              revision={ref.revision}
            />
            {token.after}
          </span>
        );
      })}
    </span>
  );
}
