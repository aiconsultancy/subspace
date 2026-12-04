import { Link, useRouter } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

import type { DocumentItem } from "./types.ts";

export interface DocumentPageLinkProps {
  readonly document: DocumentItem;
}

/** "Open page": the project document's own page. */
export function DocumentPageLink({ document }: DocumentPageLinkProps) {
  // Null outside a router.
  const router = useRouter({ warn: false }) as ReturnType<
    typeof useRouter
  > | null;

  const className = buttonVariants({ size: "sm" });

  const content = (
    <>
      Open page
      <Icon name="chevronRight" />
    </>
  );

  return router === null ? (
    <a
      className={className}
      href={`/projects/${encodeURIComponent(document.projectKey)}/documents/${encodeURIComponent(document.id)}`}
    >
      {content}
    </a>
  ) : (
    <Link
      className={className}
      to="/projects/$projectKey/documents/$documentId"
      params={{ projectKey: document.projectKey, documentId: document.id }}
    >
      {content}
    </Link>
  );
}
