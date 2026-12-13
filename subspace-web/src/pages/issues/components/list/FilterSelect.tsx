import { NativeSelect } from "@/components/ui/input.tsx";
import { useId } from "react";

export interface Option {
  readonly value: string;
  readonly label: string;
}

/** Options under a heading of their own, after the plain options. */
export interface OptionGroup {
  readonly label: string;
  readonly options: readonly Option[];
}

export interface FilterSelectProps {
  readonly label: string;
  readonly value: string;
  readonly options: readonly Option[];
  readonly group?: OptionGroup;
  readonly onChange: (value: string) => void;
}

function optionList(options: readonly Option[]) {
  return options.map((option) => (
    <option key={option.value} value={option.value}>
      {option.label}
    </option>
  ));
}

/** One filter: a visible label above a select. */
export function FilterSelect({
  label,
  value,
  options,
  group,
  onChange,
}: FilterSelectProps) {
  const id = useId();

  return (
    <div className="flex flex-col gap-1">
      <label
        htmlFor={id}
        className="text-xs font-semibold text-muted-foreground"
      >
        {label}
      </label>
      <NativeSelect
        id={id}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      >
        {optionList(options)}
        {group === undefined || group.options.length === 0 ? null : (
          <optgroup label={group.label}>{optionList(group.options)}</optgroup>
        )}
      </NativeSelect>
    </div>
  );
}
