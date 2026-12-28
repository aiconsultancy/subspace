import { FormField } from "@/components/patterns/FormField.tsx";
import { Input } from "@/components/ui/input.tsx";

import { DocumentText } from "./DocumentText.tsx";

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
      <DocumentText
        content={content}
        locked={locked}
        readOnly={readOnly}
        // A document without text opens ready to write.
        startHere={content === ""}
        onChange={onContent}
      />
    </>
  );
}
