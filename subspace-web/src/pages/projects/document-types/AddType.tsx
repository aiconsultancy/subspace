import { useRef, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { NameForm } from "./NameForm.tsx";

export function AddType() {
  const [adding, setAdding] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  function close() {
    setAdding(false);
    trigger.current?.focus();
  }

  return (
    <div className="flex min-w-0 flex-wrap items-end gap-2">
      <Button
        ref={trigger}
        size="sm"
        variant="outline"
        aria-expanded={adding}
        onClick={() => {
          setAdding(true);
        }}
      >
        Add type
      </Button>
      {adding ? <NameForm onClose={close} /> : null}
    </div>
  );
}
