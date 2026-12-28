import { Dialog } from "radix-ui";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useSearchSupport } from "@/integrations/search/support.ts";

/** The top bar's Search button; phones have it in the bottom bar instead. */
export function SearchButton() {
  if (!useSearchSupport()) return null;

  return (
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
  );
}
