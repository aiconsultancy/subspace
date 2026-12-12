import { useId, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { useArchivedThreads } from "@/integrations/issues/queries.ts";

import { ArchivePage } from "./ArchivePage.tsx";
import { ArchivedThread } from "./ArchivedThread.tsx";
import { useCursorHistory } from "./use-cursor-history.ts";

import type { RefObject } from "react";
import type { Conversation } from "./use-conversation.ts";

export interface ArchivedThreadsProps {
  readonly issueKey: string;
  readonly conversation: Conversation;
  readonly userId: string;
  readonly canRestore: boolean;
  readonly disclosureRef: RefObject<HTMLButtonElement | null>;
}

/** Archived roots, with replies loaded only when opened. */
export function ArchivedThreads({
  issueKey,
  conversation,
  userId,
  canRestore,
  disclosureRef,
}: ArchivedThreadsProps) {
  const [open, setOpen] = useState(false);
  const navigation = useCursorHistory();
  const panelId = useId();
  const headingId = useId();
  const archive = useArchivedThreads(issueKey, navigation.cursor, open);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h4 id={headingId}>
        <Button
          ref={disclosureRef}
          variant="ghost"
          size="sm"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => {
            setOpen(!open);
          }}
        >
          Archived threads
        </Button>
      </h4>
      <div id={panelId} hidden={!open}>
        {open ? (
          <ArchivePage
            query={archive}
            navigation={navigation}
            label="archived threads"
          >
            {archive.data ? (
              archive.data.items.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">
                  {navigation.hasPrevious
                    ? "No archived threads on this page."
                    : "No archived threads."}
                </p>
              ) : (
                <ol className="flex flex-col">
                  {archive.data.items.map((root) => (
                    <ArchivedThread
                      key={root.id}
                      root={root}
                      issueKey={issueKey}
                      conversation={conversation}
                      userId={userId}
                      canRestore={canRestore}
                      onRestored={() => {
                        disclosureRef.current?.focus();
                      }}
                    />
                  ))}
                </ol>
              )
            ) : null}
          </ArchivePage>
        ) : null}
      </div>
    </section>
  );
}
