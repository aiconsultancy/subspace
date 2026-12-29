import { OrganisationTemplates } from "@/pages/documents/templates/OrganisationTemplates.tsx";
import { DocumentTypes } from "@/pages/projects/document-types/DocumentTypes.tsx";

import { AdminHeader } from "./AdminHeader.tsx";

/** Settings that apply to every project: the document types and templates. */
export function OrganisationPage() {
  return (
    <>
      <AdminHeader
        title="Organisation"
        description="Settings that apply to every project."
      />
      <DocumentTypes />
      <OrganisationTemplates />
    </>
  );
}
