import { useState } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

interface FleetGrantAddProps {
  /** Everyone without a grant. */
  readonly subjects: readonly string[];
  readonly nameOf: (subject: string) => string;
  /** A link named someone who cannot be found. */
  readonly unavailable: boolean;
  readonly busy: boolean;
  readonly onAdd: (subject: string) => void;
}

/** Picks someone without a grant. Adding them opens a row; saving it writes. */
export function FleetGrantAdd({
  subjects,
  nameOf,
  unavailable,
  busy,
  onAdd,
}: FleetGrantAddProps) {
  const [choice, setChoice] = useState("");
  const chosen = subjects.includes(choice) ? choice : "";

  if (subjects.length === 0) return null;

  return (
    <div className="flex flex-wrap items-end gap-2">
      <FormField id="fleet-access-add" label="Give access to">
        <NativeSelect
          id="fleet-access-add"
          value={chosen}
          disabled={busy}
          onChange={(event) => {
            setChoice(event.target.value);
          }}
        >
          <option value="" disabled>
            {unavailable
              ? "Person unavailable. Choose someone."
              : "Someone without a grant"}
          </option>
          {subjects.map((id) => (
            <option key={id} value={id}>
              {nameOf(id)}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy || chosen === ""}
        onClick={() => {
          onAdd(chosen);
        }}
      >
        Add
      </Button>
    </div>
  );
}
