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
import { FormField } from "@/components/patterns/FormField.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { Input, Textarea } from "@/components/ui/input.tsx";

import { markdownOnlyReason } from "./formatted/markdown-only.ts";

const FormattedEditor = lazy(async () => {
  const module = await import("./formatted/FormattedEditor.tsx");

  return { default: module.FormattedEditor };
});

const modes = [
  { id: "Markdown", label: "Markdown" },
  { id: "Formatted", label: "Formatted" },
] as const;

interface DraftFieldsProps {
  readonly title: string;
  readonly content: string;
  readonly locked: boolean;
  /** The text can be read and copied, not changed. */
  readonly readOnly: boolean;
  readonly onTitle: (value: string) => void;
  readonly onContent: (value: string) => void;
}

export function DraftFields({
  title,
  content,
  locked,
  readOnly,
  onTitle,
  onContent,
}: DraftFieldsProps) {
  const [mode, setMode] = useState<"Markdown" | "Formatted">("Markdown");

  const [warning, setWarning] = useState<{ source: string; reason: string }>();
  const text = useRef<HTMLTextAreaElement>(null);

  const start = useEffectEvent(() => {
    if (content === "") text.current?.focus();
  });

  // A document without text opens ready to write.
  useEffect(() => {
    start();
  }, []);

  // A reload can replace the source while the warning is visible.
  const reason = warning?.source === content ? warning.reason : null;

  return (
    <>
      <FormField
        id="draft-title"
        label="Title"
        error={title.trim() ? undefined : "Enter a title."}
      >
        <Input
          id="draft-title"
          maxLength={200}
          aria-invalid={!title.trim()}
          aria-describedby={title.trim() ? undefined : "draft-title-error"}
          disabled={locked}
          readOnly={readOnly}
          value={title}
          onChange={(event) => {
            onTitle(event.target.value);
          }}
        />
      </FormField>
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
            onContent(event.target.value);
          }}
        />
      ) : (
        <Suspense fallback={<p>Loading editor…</p>}>
          <FormattedEditor
            value={content}
            onChange={onContent}
            disabled={locked || readOnly}
          />
        </Suspense>
      )}
      {content.length > documentContentLimit ? (
        <Callout tone="error">
          Keep the document to {documentContentLimit.toLocaleString("en-GB")}{" "}
          characters or fewer.
        </Callout>
      ) : null}
    </>
  );
}
