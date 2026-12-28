import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";

import { NativeSelect } from "@/components/ui/input.tsx";

import { listCaptionClass } from "./list-row.ts";

interface Choice {
  readonly id: string;
  readonly name: string;
}

export interface InitiativeSelectProps {
  readonly initiatives: readonly Choice[];
  readonly selected: Choice | undefined;
}

/** Narrows the list to an initiative's fleets, through the address. */
export function InitiativeSelect({
  initiatives,
  selected,
}: InitiativeSelectProps) {
  const navigate = useNavigate();

  return (
    <>
      <label
        htmlFor="channels-initiative"
        className={cn(listCaptionClass, "px-2 pb-1")}
      >
        Initiative
      </label>
      <NativeSelect
        id="channels-initiative"
        value={selected?.id ?? ""}
        onChange={(event) => {
          void navigate({
            to: ".",
            search: (previous) => ({
              ...previous,
              initiative: event.target.value || undefined,
            }),
            replace: true,
          });
        }}
        className="mb-2 w-full max-md:h-11"
      >
        <option value="">All initiatives</option>
        {initiatives.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </NativeSelect>
    </>
  );
}
