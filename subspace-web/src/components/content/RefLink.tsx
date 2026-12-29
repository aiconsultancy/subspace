import { Link, useRouter } from "@tanstack/react-router";
import { use } from "react";

import { refPath } from "@/lib/refs/ref-route.ts";
import { useIssueReturnSearch } from "@/pages/issues/issue-return-search-context.ts";

import { ContentTabIndexContext } from "./content-tab-index.ts";

import type { ReactNode, Ref } from "react";
import type { RefKind } from "@/lib/refs/ref-pattern.ts";

export interface RefLinkProps {
  readonly kind: RefKind;
  readonly refKey: string;
  /** The document revision the text names, if any. */
  readonly revision: number | null;
  readonly className: string;
  readonly children: ReactNode;
  readonly describedBy?: string | undefined;
  readonly linkRef?: Ref<HTMLAnchorElement>;
  readonly onClick?: () => void;
}

/**
 * The link a key opens: `/issues/<key>`, `/decisions/<key>` or
 * `/documents/<key>` (with `?revision=` when the text names one). A pull
 * request opens on GitHub in a new tab. Outside a router, as in some
 * component tests, it is a plain link.
 */
export function RefLink({
  kind,
  refKey,
  revision,
  className,
  children,
  describedBy,
  linkRef,
  onClick,
}: RefLinkProps) {
  const tabIndex = use(ContentTabIndexContext);
  const issueSearch = useIssueReturnSearch();

  // Null outside a router.
  const router = useRouter({ warn: false }) as ReturnType<
    typeof useRouter
  > | null;

  if (router === null || kind === "pullRequest") {
    return (
      <a
        ref={linkRef}
        href={refPath({ kind, key: refKey, revision })}
        target={kind === "pullRequest" ? "_blank" : undefined}
        rel="noreferrer"
        className={className}
        aria-describedby={describedBy}
        tabIndex={tabIndex}
        onClick={onClick}
      >
        {children}
      </a>
    );
  }

  switch (kind) {
    case "issue": {
      return (
        <Link
          ref={linkRef}
          to="/issues/$issueKey"
          params={{ issueKey: refKey }}
          search={issueSearch}
          className={className}
          aria-describedby={describedBy}
          tabIndex={tabIndex}
          onClick={onClick}
        >
          {children}
        </Link>
      );
    }

    case "decision": {
      return (
        <Link
          ref={linkRef}
          to="/decisions/$decisionId"
          params={{ decisionId: refKey }}
          search={(previous) =>
            router.state.matches.some(
              ({ routeId }) => routeId === "/_shell/decisions/$decisionId",
            )
              ? previous
              : {}
          }
          className={className}
          aria-describedby={describedBy}
          tabIndex={tabIndex}
          onClick={onClick}
        >
          {children}
        </Link>
      );
    }

    case "document": {
      return (
        <Link
          ref={linkRef}
          to="/documents/$reference"
          params={{ reference: refKey }}
          search={revision === null ? {} : { revision: String(revision) }}
          className={className}
          aria-describedby={describedBy}
          tabIndex={tabIndex}
          onClick={onClick}
        >
          {children}
        </Link>
      );
    }
  }
}
