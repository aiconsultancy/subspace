import { Suspense, lazy, useState } from "react";

import { documentContentLimit } from "@/integrations/documents/types.ts";
import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { Input, Textarea } from "@/components/ui/input.tsx";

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
  readonly onTitle: (value: string) => void;
  readonly onContent: (value: string) => void;
}

export function DraftFields({
  title,
  content,
  locked,
  onTitle,
  onContent,
}: DraftFieldsProps) {
  const [mode, setMode] = useState<"Markdown" | "Formatted">("Markdown");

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
        onSelect={setMode}
      />
      {mode === "Markdown" ? (
        <Textarea
          aria-label="Markdown content"
          className="min-h-70 font-mono"
          rows={18}
          value={content}
          disabled={locked}
          onChange={(event) => {
            onContent(event.target.value);
          }}
        />
      ) : (
        <Suspense fallback={<p>Loading editor…</p>}>
          <FormattedEditor
            value={content}
            onChange={onContent}
            disabled={locked}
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
