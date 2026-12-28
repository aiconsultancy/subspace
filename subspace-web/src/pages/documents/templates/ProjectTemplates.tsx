import { useId } from "react";

import { useTemplates } from "@/integrations/documents/templates.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { projectLabel } from "@/pages/documents/use-document-home.ts";

import { TemplateRow } from "./TemplateRow.tsx";
import { TemplatesPanel } from "./TemplatesPanel.tsx";
import { useTypeLabel } from "./use-type-label.ts";

import type { Project } from "@/integrations/projects/types.ts";

/** A project's own templates, and below them the organisation's that it offers too. */
export function ProjectTemplates({ project }: { readonly project: Project }) {
  const id = useId();
  const query = useTemplates(project.id);
  const data = unlessGone(query.data, query.error);
  const labelOf = useTypeLabel();

  const offered =
    data?.organisation.filter(({ archivedAt }) => archivedAt === null) ?? [];

  return (
    <TemplatesPanel
      owner={{
        home: { kind: "project", projectId: project.id },
        name: projectLabel(project),
      }}
      help="Offered when someone creates a document in this project."
      none="This project has no templates of its own yet."
      query={query}
      templates={data?.project}
    >
      {offered.length > 0 ? (
        <section aria-labelledby={id} className="mt-1 flex flex-col gap-2">
          <h3 id={id} className="text-xs font-semibold text-muted-foreground">
            From the organisation
          </h3>
          <ul
            aria-labelledby={id}
            className="divide-y divide-line border-t border-line"
          >
            {offered.map((template) => (
              <TemplateRow
                key={template.id}
                template={template}
                caption={labelOf(template.documentTypeId) ?? "No type"}
              >
                <p className="w-full text-xs text-muted-foreground sm:w-auto">
                  Managed by administrators
                </p>
              </TemplateRow>
            ))}
          </ul>
        </section>
      ) : null}
    </TemplatesPanel>
  );
}
