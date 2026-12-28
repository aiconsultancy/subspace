import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

/**
 * Where a refused write of a form shows: beside the fields that `fieldMap`
 * knows, or above the form when no field shows it. `what` is what the form
 * writes, in lower case.
 */
export function placeProblem<Field extends string>(
  cause: Error | null,
  what: string,
  fieldMap: Readonly<Partial<Record<string, Field>>>,
): {
  readonly fields: Partial<Record<Field, string>>;
  readonly summary: string | null;
} {
  if (cause === null) return { fields: {}, summary: null };

  const error = toApiError(cause);
  const { fields, others } = splitFieldErrors(error, fieldMap);

  if (others.length > 0) return { fields, summary: others.join(" ") };

  return {
    fields,
    summary: Object.keys(fields).length > 0 ? null : writeProblem(error, what),
  };
}
