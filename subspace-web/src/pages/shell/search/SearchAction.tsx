import { Dialog } from "radix-ui";
import { Suspense, lazy } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { useSearchModal } from "./use-search-modal.ts";

const SearchPalette = lazy(async () => {
  const { SearchPalette: Palette } = await import("./SearchPalette.tsx");

  return { default: Palette };
});

/** Opens workspace search only when the signed-in API advertises the endpoint. */
export function SearchAction() {
  const { me } = useIdentity();
  const supported = me.features.includes("globalSearch");
  const { open, onOpenChange, restoreFocus } = useSearchModal(supported);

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
            projectEvidence={me.features.includes("projectEvidence")}
            onClose={() => {
              onOpenChange(false);
            }}
            restoreFocus={restoreFocus}
          />
        </Suspense>
      ) : null}
    </Dialog.Root>
  );
}
