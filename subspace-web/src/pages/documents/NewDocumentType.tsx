import { FieldError } from "@/components/patterns/FieldError.tsx";

import { DocumentTypeField } from "./DocumentTypeField.tsx";

import type { StartFromState } from "./use-start-from.ts";

/** Which type the copy of a template gets. A retired one can't go to a new document. */
function copied(type: StartFromState["copiedType"]) {
  if (type === undefined) return "It gets the template’s type.";

  return (
    <>
      Type:{" "}
      <strong className="font-semibold text-strong">
        {type?.isActive ? type.name : "None"}
      </strong>
      {type?.isActive === false ? `, as ${type.name} is retired.` : "."}
    </>
  );
}

// The API asks for another type then, which a template's copy can't choose.
const typeRetired =
  "The template’s type has been retired. Choose Create document again to go on without a type.";

/** The type of a new document: a choice for a blank one, and else what its template says, if it has one. */
export function NewDocumentType({
  start,
  error,
}: {
  readonly start: StartFromState;
  readonly error: string | undefined;
}) {
  if (start.template === null)
    return (
      <DocumentTypeField
        id="new-document-type"
        value={start.typeId}
        error={error}
        onChange={start.handleType}
      />
    );

  if (start.template === undefined) return null;

  const retired = error !== undefined && start.copiedType?.isActive === false;

  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs text-muted-foreground">
        {copied(start.copiedType)} You get an ordinary copy: later changes to
        the template leave it alone.
      </p>
      <FieldError id="new-document-type-error">
        {retired ? typeRetired : error}
      </FieldError>
    </div>
  );
}
