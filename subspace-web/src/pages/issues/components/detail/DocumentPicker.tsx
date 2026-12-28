import { Dialog } from "radix-ui";
import { useState } from "react";

import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { useSearchDraft } from "@/components/patterns/use-search-draft.ts";
import { Button } from "@/components/ui/button.tsx";
import {
  useChangeDocumentLinks,
  useDocumentSearch,
} from "@/integrations/documents/links.ts";
import { documentLinkLimit } from "@/integrations/documents/types.ts";

import { DocumentChoices } from "./DocumentChoices.tsx";
import { LinkProblem } from "./LinkProblem.tsx";

import type { LinkDocumentsProps } from "./LinkDocuments.tsx";

interface DocumentPickerProps extends LinkDocumentsProps {
  readonly onClose: () => void;
}

const conflictText =
  "Someone else changed this issue. Your choice is kept, so you can try again.";

function linkLabel(count: number) {
  if (count === 0) return "Link documents";

  return count === 1 ? "Link 1 document" : `Link ${String(count)} documents`;
}

/**
 * Finds documents by title or text and links the ticked ones in one
 * request. Ticks last through every search, and through a refusal.
 */
export function DocumentPicker({
  issue,
  linked,
  onClose,
}: DocumentPickerProps) {
  const [q, setQ] = useState("");
  const search = useSearchDraft(q, setQ);
  const found = useDocumentSearch(q);
  const link = useChangeDocumentLinks(issue);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());

  // Someone else may link a ticked document while the dialog is open.
  const linkedIds = new Set(linked.map(({ id }) => id));
  const chosen = [...ticked].filter((id) => !linkedIds.has(id));
  const full = chosen.length >= documentLinkLimit;

  const tick = (id: string, on: boolean) => {
    setTicked((previous) => {
      const next = new Set(previous);

      if (on) next.add(id);
      else next.delete(id);

      return next;
    });
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-4 sm:px-6">
        <UrlSearchBox
          label="Search documents"
          placeholder="Search titles and text"
          search={search}
          maxLength={200}
          className="shrink-0"
        />
        <DocumentChoices
          found={found}
          term={q}
          linkedIds={linkedIds}
          ticked={ticked}
          locked={link.isPending}
          full={full}
          onTick={tick}
        />
      </div>
      <div className="flex flex-col gap-3 border-t border-line px-4 py-3 sm:px-6">
        <LinkProblem error={link.error} conflictText={conflictText} />
        <output className="text-[13px] text-muted-foreground empty:hidden">
          {full
            ? `You can link up to ${String(documentLinkLimit)} documents at once.`
            : null}
        </output>
        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-3">
          <Dialog.Description className="min-w-0 flex-1 basis-60 text-xs text-muted-foreground">
            Linking does not share a document. People who cannot read it will
            not see it on the issue.
          </Dialog.Description>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={chosen.length === 0 || link.isPending}
              onClick={() => {
                link.mutate(
                  { action: "add", documentIds: chosen },
                  { onSuccess: onClose },
                );
              }}
            >
              {linkLabel(chosen.length)}
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
