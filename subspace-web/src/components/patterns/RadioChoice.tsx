export interface RadioChoiceProps {
  /** The group's name; the choice's IDs start with it. */
  readonly name: string;
  readonly value: string;
  readonly label: string;
  /** What choosing it does. */
  readonly help: string;
  readonly checked: boolean;
  readonly onChoose: () => void;
}

/**
 * One choice of a radio group, with its help under it. Put the choices in
 * a `fieldset` whose `legend` asks the question.
 *
 * ```tsx
 * <RadioChoice name="grant-role" value="viewer" label="Viewer" help="Reads everything."
 *   checked={role === "viewer"} onChoose={() => setRole("viewer")} />
 * ```
 */
export function RadioChoice({
  name,
  value,
  label,
  help,
  checked,
  onChoose,
}: RadioChoiceProps) {
  const id = `${name}-${value}`;

  return (
    <div className="flex items-start gap-2.5">
      <input
        id={id}
        type="radio"
        name={name}
        value={value}
        checked={checked}
        aria-describedby={`${id}-help`}
        className="mt-1 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
        onChange={onChoose}
      />
      <div className="flex min-w-0 flex-col">
        <label htmlFor={id} className="font-semibold">
          {label}
        </label>
        <p
          id={`${id}-help`}
          className="text-xs wrap-anywhere text-muted-foreground"
        >
          {help}
        </p>
      </div>
    </div>
  );
}
