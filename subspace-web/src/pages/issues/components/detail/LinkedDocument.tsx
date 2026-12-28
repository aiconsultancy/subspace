import { DateText } from "@/components/patterns/DateText.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { DocumentLink } from "@/pages/documents/components/DocumentLink.tsx";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";

interface LinkedDocumentProps {
  readonly document: DocumentListItem;
  readonly busy: boolean;
  /** Undefined for someone who may not change the issue's links. */
  readonly onUnlink: ((id: string) => void) | undefined;
}

/** A linked document: its title, type, home, revision and last save. */
export function LinkedDocument({
  document,
  busy,
  onUnlink,
}: LinkedDocumentProps) {
  const { title, documentType, revisionNumber, archivedAt } = document;
  const home = useDocumentHome(document.home).label;

  return (
    <li className="grid grid-cols-[16px_minmax(0,1fr)] items-start gap-x-2.5 gap-y-1 py-2.5 first:pt-0 last:pb-0 sm:grid-cols-[16px_minmax(0,1fr)_auto]">
      <Icon name="documents" className="mt-0.5 text-muted-foreground" />
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <DocumentLink
            document={document}
            className="min-w-0 rounded-sm font-semibold wrap-anywhere text-strong hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {title}
          </DocumentLink>
          {documentType === null ? null : (
            <span className="rounded bg-muted px-2 py-0.5 text-xs wrap-anywhere">
              {documentType.name}
            </span>
          )}
        </div>
        <p className="text-[13px] wrap-anywhere text-muted-foreground">
          {home === null ? "Revision " : `${home}, revision `}
          {revisionNumber}, <DateText value={document.lastSavedAt} />
          {archivedAt === null ? null : " · Archived"}
        </p>
      </div>
      {onUnlink === undefined ? null : (
        <Button
          size="sm"
          variant="ghost"
          className="col-start-2 justify-self-start max-sm:-ml-3 sm:col-start-3"
          aria-label={`Unlink ${title}`}
          disabled={busy}
          onClick={() => {
            onUnlink(document.id);
          }}
        >
          Unlink
        </Button>
      )}
    </li>
  );
}
