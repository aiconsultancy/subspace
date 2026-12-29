import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";
import { FavouriteButton } from "@/pages/documents/FavouriteButton.tsx";
import { projectDocumentCaption } from "@/pages/projects/project-documents.ts";

import { PageMenu } from "./PageMenu.tsx";
import { indentOf } from "./catalogue-classes.ts";

import type { ReactNode } from "react";
import type { PageMenuProps } from "./PageMenu.tsx";

interface PageRowProps extends PageMenuProps {
  /** Its child pages, shown while the row is open; null without any. */
  readonly children: ReactNode;
}

/** One page of the tree: open or close its child pages, read it, or use its menu. */
export function PageRow({
  tree,
  page,
  level,
  before,
  after,
  children,
}: PageRowProps) {
  const { catalogueTrail } = useServices();
  const parent = children !== null;

  const open =
    useSyncExternalStore(catalogueTrail.subscribe, () =>
      catalogueTrail.isOpen(page.id),
    ) && parent;

  return (
    <li aria-level={level}>
      <div
        className={cn(
          "relative flex min-h-10 pointer-coarse:min-h-[44px] items-center gap-2 pr-1.5 hover:bg-pane",
          indentOf(level),
        )}
      >
        {parent ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`Child pages of ${page.title}`}
            className="relative z-10 flex size-5 min-h-0 shrink-0 items-center justify-center rounded-sm text-muted-foreground after:absolute after:-inset-x-0.5 after:-inset-y-2.5 pointer-coarse:after:-inset-y-[13px] hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
            onClick={() => {
              catalogueTrail.setOpen(page.id, !open);
            }}
          >
            <Icon
              name="chevronDown"
              size={14}
              className={open ? "" : "-rotate-90"}
            />
          </button>
        ) : (
          <span className="w-5 shrink-0" />
        )}
        <Icon
          name="documents"
          size={16}
          className="hidden shrink-0 text-muted-foreground sm:block"
        />
        <div className="flex min-w-0 flex-1 flex-col py-2 sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-2.5">
          <Link
            to="/projects/$projectKey/documents/$documentId"
            params={{ projectKey: tree.project.key, documentId: page.id }}
            search={{ ...tree.search, revision: page.revisionNumber }}
            className="font-semibold wrap-anywhere text-strong no-underline outline-none after:absolute after:inset-0 hover:no-underline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-solid focus-visible:after:outline-ring"
          >
            {page.title}
          </Link>
          <span className="text-sm text-muted-foreground">
            {projectDocumentCaption(page)}
          </span>
        </div>
        <span className="hidden shrink-0 text-sm text-muted-foreground sm:block">
          <DateText value={page.lastSavedAt} />
        </span>
        <FavouriteButton document={page} />
        <PageMenu
          tree={tree}
          page={page}
          level={level}
          before={before}
          after={after}
        />
      </div>
      {open ? children : null}
    </li>
  );
}
