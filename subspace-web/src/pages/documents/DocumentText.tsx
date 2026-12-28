import {
  Suspense,
  lazy,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { documentContentLimit } from "@/integrations/documents/types.ts";
import { Callout } from "@/components/patterns/Callout.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { Textarea } from "@/components/ui/input.tsx";

import { markdownOnlyReason } from "./formatted/markdown-only.ts";

const FormattedEditor = lazy(async () => {
  const module = await import("./formatted/FormattedEditor.tsx");

  return { default: module.FormattedEditor };
});

const modes = [
  { id: "Markdown", label: "Markdown" },
  { id: "Formatted", label: "Formatted" },
] as const;

interface DocumentTextProps {
  readonly content: string;
  /** Takes no focus either. */
  readonly locked?: boolean;
  /** The text can be read and copied, not changed. */
  readonly readOnly?: boolean;
  /** Has the focus when it opens, ready to write. */
  readonly startHere?: boolean;
  readonly onChange: (value: string) => void;
}

/** The Markdown of a document or a template, to write as it is or formatted. */
export function DocumentText({
  content,
  locked = false,
  readOnly = false,
  startHere = false,
  onChange,
}: DocumentTextProps) {
  const [mode, setMode] = useState<"Markdown" | "Formatted">("Markdown");

  const [warning, setWarning] = useState<{ source: string; reason: string }>();
  const text = useRef<HTMLTextAreaElement>(null);

  const start = useEffectEvent(() => {
    if (startHere) text.current?.focus();
  });

  useEffect(() => {
    start();
  }, []);

  // A reload can replace the source while the warning is visible.
  const reason = warning?.source === content ? warning.reason : null;

  return (
    <>
      <ToggleTabs
        label="Editing mode"
        items={modes}
        current={mode}
        onSelect={(next) => {
          if (next === "Formatted" && mode === "Markdown") {
            const problem = markdownOnlyReason(content);

            if (problem) {
              setWarning({ source: content, reason: problem });

              return;
            }
          }

          setWarning(undefined);
          setMode(next);
        }}
      />
      {reason ? (
        <Callout tone="warning">
          Keep editing in Markdown to preserve {reason}. Formatted edits could
          change this content.
        </Callout>
      ) : null}
      {mode === "Markdown" ? (
        <Textarea
          ref={text}
          aria-label="Markdown content"
          className="min-h-70 font-mono"
          rows={18}
          value={content}
          disabled={locked}
          readOnly={readOnly}
          onChange={(event) => {
            setWarning(undefined);
            onChange(event.target.value);
          }}
        />
      ) : (
        <Suspense fallback={<p>Loading editor…</p>}>
          <FormattedEditor
            value={content}
            onChange={onChange}
            disabled={locked || readOnly}
          />
        </Suspense>
      )}
      {content.length > documentContentLimit ? (
        <Callout tone="error">
          Keep the text to {documentContentLimit.toLocaleString("en-GB")}{" "}
          characters or fewer.
        </Callout>
      ) : null}
    </>
  );
}
