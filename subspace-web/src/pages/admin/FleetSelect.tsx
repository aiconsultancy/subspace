import { FormField } from "@/components/patterns/FormField.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

interface FleetSelectProps {
  readonly fleets: readonly { readonly id: string; readonly name: string }[];
  readonly fleetId: string;
  readonly onSelect: (id: string) => void;
}

/** Keep an unavailable selection visible until the person picks a replacement. */
export function FleetSelect({ fleets, fleetId, onSelect }: FleetSelectProps) {
  return (
    <FormField id="fleet-select" label="Fleet" className="max-w-sm">
      <NativeSelect
        id="fleet-select"
        value={fleetId}
        onChange={(event) => {
          onSelect(event.target.value);
        }}
      >
        {fleetId === "" ? (
          <option value="" disabled>
            Fleet unavailable. Select a fleet.
          </option>
        ) : null}
        {fleets.map((fleet) => (
          <option key={fleet.id} value={fleet.id}>
            {fleet.name}
          </option>
        ))}
      </NativeSelect>
    </FormField>
  );
}
