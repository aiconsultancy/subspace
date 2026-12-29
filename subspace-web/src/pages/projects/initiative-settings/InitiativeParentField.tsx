import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import type { useInitiativeParentChoices } from "./use-initiative-parent-choices.ts";

export function InitiativeParentField({
  id,
  value,
  choices,
  onChange,
}: {
  readonly id: string;
  readonly value: string | null;
  readonly choices: ReturnType<typeof useInitiativeParentChoices>;
  readonly onChange: (parentId: string | null) => void;
}) {
  const { directory, parents, existingParent, unavailable } = choices;

  return (
    <FormField id={id} label="Parent initiative">
      <NativeSelect
        id={id}
        value={value ?? ""}
        disabled={directory.data === undefined}
        onChange={(event) => {
          onChange(event.target.value || null);
        }}
      >
        <option value="">Top level</option>
        {unavailable ? (
          <option value={value ?? ""} disabled>
            {existingParent?.name ?? "Unavailable parent"}
          </option>
        ) : null}
        {parents.map((item) => (
          <option key={item.id} value={item.id}>
            {[...item.path.map(({ name }) => name), item.name].join(" / ")}
          </option>
        ))}
      </NativeSelect>
      {directory.data === undefined && directory.isError ? (
        <p className="text-sm">
          Could not load parent choices.{" "}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={directory.isFetching}
            onClick={() => {
              void directory.refetch();
            }}
          >
            Retry parent choices
          </Button>
        </p>
      ) : null}
    </FormField>
  );
}
