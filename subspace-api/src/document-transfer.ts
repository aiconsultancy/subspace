import { HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import {
  ExportedDocument,
  ExportQuery,
  ImportDocuments,
  ImportedDocuments,
} from "./core-documents/transfer";
import { BearerAuth, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors as error } from "./problems";
import { runDocumentRequest as run } from "./project-documents/records";
import { exportDocumentWith, importDocumentsWith } from "./stores/documents/transfer";
import { Ref } from "./validation";

export const documentTransferGroup = HttpApiGroup.make("documentTransfer")
  .add(
    HttpApiEndpoint.post("importDocuments", "/documents/imports", {
      payload: ImportDocuments,
      success: ImportedDocuments,
      error,
    }),
    HttpApiEndpoint.get("exportDocument", "/documents/:reference/export", {
      params: { reference: Ref },
      query: ExportQuery,
      success: ExportedDocument,
      error,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const documentTransferHandlers = (
  handles: HttpApiBuilder.Handlers.FromGroup<typeof documentTransferGroup>,
) =>
  handles
    .handle("importDocuments", ({ payload }) =>
      run((store, member) => importDocumentsWith(store, member, payload)),
    )
    .handle("exportDocument", ({ params, query }) =>
      run((store, member) =>
        exportDocumentWith(store, member, params.reference, query.revisionNumber),
      ),
    );
