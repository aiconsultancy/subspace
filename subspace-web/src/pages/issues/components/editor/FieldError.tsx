export interface FieldErrorProps {
  readonly id: string;
  readonly text: string | undefined;
}

/** A field's error under its control, linked by `aria-describedby`. */
export function FieldError({ id, text }: FieldErrorProps) {
  if (text === undefined) return null;

  return (
    <p id={id} role="alert" className="text-xs text-danger">
      {text}
    </p>
  );
}
