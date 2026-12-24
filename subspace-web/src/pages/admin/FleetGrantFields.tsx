import { FormField } from "@/components/patterns/FormField.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { NativeSelect } from "@/components/ui/input.tsx";
import {
  eligibleForOptions,
  fleetRoleHelp,
  fleetRoleLabels,
  fleetRoleOrder,
  readFleetRole,
} from "./fleet-access.ts";

import type { GrantDraft } from "./fleet-access.ts";

const options = [
  { key: "officerCode", label: "Allow OfficerCode" },
  { key: "pairing", label: "Allow pairing" },
  { key: "providers", label: "Allow provider management" },
] as const;

interface FleetGrantFieldsProps {
  readonly value: GrantDraft;
  readonly maximum: GrantDraft;
  readonly disabled: boolean;
  readonly errors: Partial<
    Record<"role" | "officerCode" | "pairing" | "providers", string>
  >;
  readonly onChange: (update: Partial<GrantDraft>) => void;
}

/** Role and optional capabilities, within what the administrator can grant. */
export function FleetGrantFields({
  value,
  maximum,
  disabled,
  errors,
  onChange,
}: FleetGrantFieldsProps) {
  const { role, pairing, providers } = value;

  const roles = Object.keys(fleetRoleLabels)
    .map((option) => readFleetRole(option))
    .filter((option) => option !== null);

  const maxRole = maximum.role === null ? 0 : fleetRoleOrder[maximum.role];

  return (
    <>
      <FormField
        id="fleet-access-role"
        label="Role"
        className="max-w-sm"
        help={role === null ? undefined : fleetRoleHelp[role]}
        error={errors.role}
      >
        <NativeSelect
          id="fleet-access-role"
          aria-invalid={invalidWith(errors.role)}
          aria-describedby={describedBy(
            role !== null && "fleet-access-role-help",
            errors.role && "fleet-access-role-error",
          )}
          disabled={disabled}
          value={role ?? ""}
          onChange={(event) => {
            const next = readFleetRole(event.target.value);
            const keepOptions = eligibleForOptions(next);
            onChange({
              role: next,
              officerCode: keepOptions && value.officerCode,
              pairing: keepOptions && pairing,
              providers: keepOptions && providers,
            });
          }}
        >
          <option value="" disabled>
            No direct grant
          </option>
          {roles
            .filter((option) => fleetRoleOrder[option] <= maxRole)
            .map((option) => (
              <option key={option} value={option}>
                {fleetRoleLabels[option]}
              </option>
            ))}
        </NativeSelect>
      </FormField>
      {eligibleForOptions(role) ? (
        <div className="flex flex-wrap gap-4">
          {options.map(({ key, label }) => {
            const id = `fleet-access-${key}`;
            const error = errors[key];

            return (
              <FormField key={key} id={id} label={label} error={error}>
                <input
                  id={id}
                  type="checkbox"
                  disabled={disabled || !maximum[key]}
                  checked={value[key]}
                  aria-invalid={invalidWith(error)}
                  aria-describedby={describedBy(error && `${id}-error`)}
                  className="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                  onChange={(event) => {
                    onChange({ [key]: event.target.checked });
                  }}
                />
              </FormField>
            );
          })}
        </div>
      ) : null}
    </>
  );
}
