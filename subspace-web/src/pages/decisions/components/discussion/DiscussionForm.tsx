import { useId } from "react";

import { CommentMentionEditor } from "@/components/patterns/comment-mentions/CommentMentionEditor.tsx";
import { Button } from "@/components/ui/button.tsx";

interface DiscussionFormProps {
  readonly project: string;
  readonly label: string;
  readonly submit: string;
  readonly value: string;
  readonly busy: boolean;
  readonly notice?: string | null;
  readonly onChange: (text: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel?: () => void;
}

export function DiscussionForm({
  project,
  label,
  submit,
  value,
  busy,
  notice,
  onChange,
  onSubmit,
  onCancel,
}: DiscussionFormProps) {
  const id = useId();

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();

        if (!busy && value.trim() !== "") onSubmit();
      }}
    >
      <label className="text-[13px] font-semibold" htmlFor={id}>
        {label}
      </label>
      <CommentMentionEditor
        id={id}
        project={project}
        value={value}
        onChange={onChange}
        focusOnOpen={onCancel !== undefined}
        className="min-h-20"
      />
      {notice ? (
        <p role="alert" className="text-sm text-danger">
          {notice}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        {onCancel === undefined ? null : (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" size="sm" disabled={busy || value.trim() === ""}>
          {submit}
        </Button>
      </div>
    </form>
  );
}
