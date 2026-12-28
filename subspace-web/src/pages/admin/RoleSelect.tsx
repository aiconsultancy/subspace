import { NativeSelect } from "@/components/ui/input.tsx";

import { WaitingChange } from "./WaitingChange.tsx";
import { useWaitingChange } from "./use-waiting-change.ts";

import type {
  WaitingChangeOptions,
  WaitingPanel,
} from "./use-waiting-change.ts";

/** The panel a role is in. */
export interface RolePanel extends WaitingPanel {
  readonly onSaved: (message: string) => void;
}

export interface RoleOption<Role extends string> {
  readonly value: Role;
  readonly label: string;
  /** Not to be chosen: it only names a role that was set or chosen before. */
  readonly withheld?: boolean;
}

export interface RoleSelectProps<
  Role extends string,
> extends WaitingChangeOptions<Role> {
  readonly id: string;
  readonly className?: string;
  readonly "aria-describedby"?: string | undefined;
  readonly value: Role;
  readonly options: readonly RoleOption<Role>[];
  readonly disabled?: boolean;
  /** The latest could not be read, so the saved role may be another. */
  readonly stale: boolean;
}

/** A role that is sent only once it is confirmed below its list. */
export function RoleSelect<Role extends string>({
  id,
  className,
  "aria-describedby": describedBy,
  value,
  options,
  disabled = false,
  stale,
  ...waiting
}: RoleSelectProps<Role>) {
  const change = useWaitingChange(waiting, (draft) => draft === value);
  const { list, draft, saving, choose } = change;

  const listed = options.filter(
    (item) => !item.withheld || item.value === value || item.value === draft,
  );

  return (
    <>
      <NativeSelect
        ref={list}
        id={id}
        className={className}
        value={draft ?? value}
        disabled={disabled || saving || listed.length < 2}
        aria-describedby={describedBy}
        onChange={({ currentTarget }) => {
          const chosen = options.find(
            (item) => item.value === currentTarget.value,
          );

          choose(chosen?.value ?? null);
        }}
      >
        {listed.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </NativeSelect>
      <WaitingChange
        change={change}
        value={value}
        // Looked up as it shows: a role from above can change meanwhile.
        nameOf={(role) => options.find((item) => item.value === role)?.label}
        disabled={disabled}
        stale={stale}
      />
    </>
  );
}
