import { Dialog } from "radix-ui";
import { Suspense, lazy, useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { useOnLeave } from "./use-on-leave.ts";
import { useSearchModal } from "./use-search-modal.ts";

const loadNewIssue = async () => import("./NewIssue.tsx");

const SearchPalette = lazy(async () => {
  // Fetches New issue early, so that choosing it does not wait for its file.
  void Promise.allSettled([loadNewIssue()]);

  const { SearchPalette: Palette } = await import("./SearchPalette.tsx");

  return { default: Palette };
});

const NewIssue = lazy(async () => {
  const { NewIssue: Drawer } = await loadNewIssue();

  return { default: Drawer };
});

/**
 * Opens workspace search only when the signed-in API advertises the endpoint,
 * and the New issue drawer when search is asked for it.
 */
export function SearchAction() {
  const identity = useIdentity();
  const supported = identity.me.features.includes("globalSearch");
  const { open, onOpenChange, restoreFocus } = useSearchModal(supported);
  // The project search names, or empty; null once the drawer has gone.
  const [newIssue, setNewIssue] = useState<string | null>();

  // Leaving the page takes the drawer away, whether or not it has come.
  useOnLeave(() => {
    setNewIssue((project) => (project === undefined ? project : null));
  });

  if (!supported) return null;

  // Search is open again before the drawer came, so the person has gone on.
  if (open && typeof newIssue === "string") setNewIssue(null);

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
            identity={identity}
            onClose={() => {
              onOpenChange(false);
            }}
            onNewIssue={setNewIssue}
            restoreFocus={restoreFocus}
          />
        </Suspense>
      ) : null}
      {newIssue === undefined ? null : (
        <Suspense fallback={null}>
          <NewIssue
            identity={identity}
            project={newIssue}
            onClosed={() => {
              setNewIssue(null);
            }}
          />
        </Suspense>
      )}
    </Dialog.Root>
  );
}
