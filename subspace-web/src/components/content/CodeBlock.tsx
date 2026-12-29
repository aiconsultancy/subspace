import { Copy, WrapText } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button.tsx";
import { codeSpans } from "@/lib/markdown/code-syntax.ts";
import { diffLines } from "@/lib/markdown/diff-lines.ts";

import type { CSSProperties, ReactElement, ReactNode } from "react";

import "./content.css";

export interface CodeBlockProps {
  readonly source: string;
  /** Markdown normalises line endings for passage positions, but Copy keeps the original. */
  readonly copySource?: string | undefined;
  readonly language?: string;
  /** Draw a passage at its offset in the code, before any highlighting. */
  readonly renderText?:
    | ((text: string, offset: number) => ReactElement | string)
    | undefined;
}

async function copyCode(source: string) {
  try {
    await globalThis.navigator.clipboard.writeText(source);
    toast.success("Code copied.");
  } catch {
    toast.error(
      "Couldn’t copy the code. Select the text and copy it manually.",
    );
  }
}

function plain(text: string) {
  return text;
}

// A large preview must not mount tens of thousands of React elements in one turn.
const MAX_PARTS = 4096;

/** Source text from a Markdown code fence or a checkout patch, with optional passage marks. */
export function CodeBlock({
  source,
  copySource = source,
  language = "",
  renderText = plain,
}: CodeBlockProps) {
  const [wrap, setWrap] = useState(true);
  const name = language.toLowerCase();
  const diff = name === "diff" || name === "patch";

  const { content, gutterStyle } = useMemo<{
    readonly content: ReactNode;
    readonly gutterStyle?: CSSProperties & {
      readonly "--diff-gutter-width": string;
    };
  }>(() => {
    if (diff) {
      const rows = diffLines(source, MAX_PARTS);

      if (!rows) return { content: renderText(source, 0) };

      let digits = 5;

      for (const { number } of rows)
        if (number !== undefined)
          digits = Math.max(digits, String(number).length);

      return {
        gutterStyle: { "--diff-gutter-width": `${String(digits)}ch` },
        content: rows.map(({ start, text, kind, number }) => (
          <span
            key={start}
            className="diff-row"
            data-kind={kind}
            data-line={number}
          >
            {renderText(text, start)}
          </span>
        )),
      };
    }

    const spans = codeSpans(source, name);

    if (!spans || spans.length > MAX_PARTS)
      return { content: renderText(source, 0) };

    return {
      content: spans.map(({ start, text, style: className }) => (
        <span key={start} className={className}>
          {renderText(text, start)}
        </span>
      )),
    };
  }, [diff, name, renderText, source]);

  return (
    <div className="code-block min-w-0 rounded-md border border-line bg-background">
      <div className="flex flex-wrap items-center justify-between gap-1 rounded-t-md border-b border-line bg-pane px-2 py-1 text-sm select-none">
        <span className="min-w-0 px-1 font-medium wrap-anywhere text-strong">
          {diff ? "Diff" : language || "Code"}
        </span>
        <div className="flex flex-wrap gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={wrap}
            className="aria-pressed:bg-select aria-pressed:text-strong"
            onClick={() => {
              setWrap((value) => !value);
            }}
          >
            <WrapText aria-hidden="true" />
            Wrap
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              void copyCode(copySource);
            }}
          >
            <Copy aria-hidden="true" />
            Copy
          </Button>
        </div>
      </div>
      <pre
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Name the native code block’s scroll area.
        role="group"
        aria-label="Code block"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Let keyboard users scroll unwrapped code.
        tabIndex={0}
        data-scrolls=""
        className="overflow-x-auto rounded-b-md font-mono text-mono leading-relaxed text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        <code
          className={
            wrap
              ? "block wrap-anywhere whitespace-pre-wrap"
              : "block w-max min-w-full whitespace-pre"
          }
          data-diff={gutterStyle !== undefined}
          style={gutterStyle}
        >
          {content}
        </code>
      </pre>
    </div>
  );
}
