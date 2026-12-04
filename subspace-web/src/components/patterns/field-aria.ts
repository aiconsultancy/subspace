/** The ARIA a form control takes from its help and error (see `FormField`). */

/** The space-separated IDs of the parts that exist; undefined for none. */
export function describedBy(
  ...ids: readonly (string | false | null | undefined)[]
) {
  const present = ids.filter(
    (id): id is string => typeof id === "string" && id !== "",
  );

  return present.length === 0 ? undefined : present.join(" ");
}

/** `aria-invalid` for a control with this error. */
export function invalidWith(error: string | null | undefined) {
  return error === undefined || error === null || error === ""
    ? undefined
    : true;
}
