import { DropdownMenu } from "radix-ui";

import { menuItemClass } from "@/components/patterns/classes.ts";

import { RowMenu } from "./RowMenu.tsx";
import { useUnarchivePage } from "@/pages/documents/use-unarchive-page.ts";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

interface UnarchiveMenuProps {
  readonly page: ProjectDocumentSummary;
  /** The list's section: it holds the menu, and takes the focus when the row leaves. */
  readonly section: HTMLElement | null;
}

/** An archived document's row menu. */
export function UnarchiveMenu({ page, section }: UnarchiveMenuProps) {
  const { busy, handleUnarchive } = useUnarchivePage(section);

  return (
    <RowMenu page={page} container={section}>
      <DropdownMenu.Item
        disabled={busy}
        className={menuItemClass}
        onSelect={() => {
          handleUnarchive(page);
        }}
      >
        Unarchive
      </DropdownMenu.Item>
    </RowMenu>
  );
}
