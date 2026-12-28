import { Button } from "@/components/ui/button.tsx";

import type { CataloguePage } from "./use-catalogue-page.ts";

/** Steps through a list of documents one page at a time. */
export function CataloguePager({ page }: { readonly page: CataloguePage }) {
  const { paged, nextCursor, goToPage } = page;

  if (!paged && nextCursor === null) return null;

  return (
    <nav
      aria-label="Document pages"
      className="flex flex-wrap items-center justify-end gap-2"
    >
      {paged ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            goToPage();
          }}
        >
          First page
        </Button>
      ) : null}
      {page.previousCursor === undefined ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            goToPage(page.previousCursor ?? undefined);
          }}
        >
          Previous page
        </Button>
      )}
      {nextCursor === null ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            goToPage(nextCursor);
          }}
        >
          Next page
        </Button>
      )}
    </nav>
  );
}
