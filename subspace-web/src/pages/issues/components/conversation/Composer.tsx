import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { textareaClass } from "@/pages/issues/components/fields.ts";

import type { Conversation } from "./use-conversation.ts";

/** The new comment box under the threads. */
export function Composer({
  conversation,
}: {
  readonly conversation: Conversation;
}) {
  const [body, setBody] = useState("");

  const post = async () => {
    if (await conversation.comment(body)) setBody("");
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void post();
      }}
    >
      <label htmlFor="issue-comment" className="text-[13px] font-semibold">
        Add a comment
      </label>
      <textarea
        id="issue-comment"
        placeholder="Write a comment."
        value={body}
        onChange={(event) => {
          setBody(event.target.value);
        }}
        className={`${textareaClass} min-h-22`}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 max-[640px]:flex-col max-[640px]:items-start">
        <p className="text-xs text-muted-foreground">
          Markdown works as in Subspace Desktop.
        </p>
        <Button type="submit" size="sm" disabled={conversation.busy}>
          Comment
        </Button>
      </div>
    </form>
  );
}
