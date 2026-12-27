import { Dialog } from "radix-ui";
import { Suspense, lazy, useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { useSearchModal } from "./use-search-modal.ts";

const SearchPalette = lazy(async () => {
  const { SearchPalette: Palette } = await import("./SearchPalette.tsx");

  return { default: Palette };
});

const NewIssue = lazy(async () => {
  const { NewIssue: Drawer } = await import("./NewIssue.tsx");

  return { default: Drawer };
});

interface NewIssueState {
  readonly open: boolean;
  /** The project chosen in search, or empty. */
  readonly project: string;
}

/**
 * Opens workspace search only when the signed-in API advertises the endpoint,
 * and the New issue drawer when search is asked for it.
 */
export function SearchAction() {
  const { me } = useIdentity();
  const supported = me.features.includes("globalSearch");
  const { open, onOpenChange, restoreFocus } = useSearchModal(supported);
  // Undefined until New issue is first asked for.
  const [newIssue, setNewIssue] = useState<NewIssueState>();

  if (!supported) return null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Trigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Search workspace"
          aria-keyshortcuts="Meta+K Control+K /"
        >
          <Icon name="search" size={16} />
          <span className="hidden sm:inline">Search</span>
        </Button>
      </Dialog.Trigger>
      {open ? (
        <Suspense fallback={null}>
          <SearchPalette
            user={me.userId}
            // The API learned to search documents in the same release.
            documents={me.features.includes("documentIssueLinks")}
            onClose={() => {
              onOpenChange(false);
            }}
            onNewIssue={(project) => {
              setNewIssue({ open: true, project });
            }}
            restoreFocus={restoreFocus}
          />
        </Suspense>
      ) : null}
      {newIssue ? (
        <Suspense fallback={null}>
          <NewIssue
            open={newIssue.open}
            project={newIssue.project}
            onOpenChange={(next) => {
              setNewIssue({ ...newIssue, open: next });
            }}
            restoreFocus={restoreFocus}
          />
        </Suspense>
      ) : null}
    </Dialog.Root>
  );
}
