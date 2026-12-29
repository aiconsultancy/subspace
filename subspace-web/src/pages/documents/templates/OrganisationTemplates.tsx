import { useTemplates } from "@/integrations/documents/templates.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { TemplatesPanel } from "./TemplatesPanel.tsx";

/** The organisation's own templates, which every project offers. */
export function OrganisationTemplates() {
  const query = useTemplates(null);

  return (
    <TemplatesPanel
      owner={{ home: { kind: "organisation" }, name: "Organisation" }}
      help="Offered when someone creates a document in any project."
      none="The organisation has no templates yet."
      query={query}
      templates={unlessGone(query.data, query.error)?.organisation}
    />
  );
}
