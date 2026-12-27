import { DocumentTypes } from "@/pages/projects/document-types/DocumentTypes.tsx";

import { AdminHeader } from "./AdminHeader.tsx";

/** Settings that apply to every project: the document types. */
export function OrganisationPage() {
  return (
    <>
      <AdminHeader
        current="/admin/document-types"
        title="Organisation"
        description="Settings that apply to every project."
      />
      <DocumentTypes />
    </>
  );
}
