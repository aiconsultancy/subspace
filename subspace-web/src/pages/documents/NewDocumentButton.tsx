import { useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

import { NewDocumentDrawer } from "./NewDocumentDrawer.tsx";

import type { NewDocumentTarget } from "./use-new-document.ts";

/** Opens the form for a new document, or for a new child page. */
export function NewDocumentButton({
  target,
}: {
  readonly target: NewDocumentTarget;
}) {
  const [open, setOpen] = useState(false);
  const child = target.kind === "child";

  return (
    <>
      <Button
        size="sm"
        variant={child ? "outline" : "default"}
        onClick={() => {
          setOpen(true);
        }}
      >
        {child ? <Icon name="plus" /> : null}
        {child ? "New child page" : "New document"}
      </Button>
      {open ? (
        <NewDocumentDrawer
          target={target}
          onClose={() => {
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}
