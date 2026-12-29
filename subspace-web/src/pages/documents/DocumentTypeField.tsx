import { FormField } from "@/components/patterns/FormField.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { NativeSelect } from "@/components/ui/input.tsx";
import { useDocumentTypes } from "@/integrations/projects/document-types.ts";
import { typeLabel } from "@/pages/projects/document-types/type-label.ts";

interface DocumentTypeFieldProps {
  readonly id: string;
  /** The type chosen; empty for none. */
  readonly value: string;
  /** The type saved so far: it stays on offer when it is retired. */
  readonly saved?: string | null;
  readonly error: string | undefined;
  readonly disabled?: boolean;
  readonly onChange: (typeId: string) => void;
}

/** Which of the organisation's types a document or a template gets, if any. */
export function DocumentTypeField({
  id,
  value,
  saved = null,
  error,
  disabled,
  onChange,
}: DocumentTypeFieldProps) {
  const types = useDocumentTypes().data?.items ?? [];

  const offered = types.filter((type) => type.isActive || type.id === saved);

  return (
    <FormField id={id} label="Type" error={error}>
      <NativeSelect
        id={id}
        value={value}
        disabled={disabled}
        aria-invalid={invalidWith(error)}
        aria-describedby={describedBy(error && `${id}-error`)}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      >
        <option value="">No type</option>
        {value === "" || offered.some((type) => type.id === value) ? null : (
          <option value={value}>Its current type</option>
        )}
        {offered.map((type) => (
          <option key={type.id} value={type.id}>
            {typeLabel(type)}
          </option>
        ))}
      </NativeSelect>
    </FormField>
  );
}
