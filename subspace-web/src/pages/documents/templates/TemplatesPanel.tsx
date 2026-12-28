import { useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";

import { OwnTemplates } from "./OwnTemplates.tsx";
import { TemplateDialog } from "./TemplateDialog.tsx";

import type { TemplatesQuery } from "@/integrations/documents/templates.ts";
import type { DocumentTemplateSummary } from "@/integrations/documents/types.ts";
import type { ReactNode } from "react";
import type { TemplateHome, TemplateTask } from "./TemplateDialog.tsx";

interface TemplatesPanelProps {
  readonly owner: TemplateHome;
  /** Where its templates are offered. */
  readonly help: string;
  /** Said when it has none. */
  readonly none: string;
  readonly query: TemplatesQuery;
  /** Its own templates; undefined until they are read. */
  readonly templates: readonly DocumentTemplateSummary[] | undefined;
  readonly children?: ReactNode;
}

/** The templates of a project or of the organisation, for the people who manage them and those who use them. */
export function TemplatesPanel({
  owner,
  help,
  none,
  query,
  templates,
  children,
}: TemplatesPanelProps) {
  const [task, setTask] = useState<TemplateTask | null>(null);
  const canManage = templates !== undefined && query.data?.canManage === true;

  return (
    <Panel
      title="Document templates"
      headingLevel={2}
      action={
        canManage ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setTask({ kind: "new" });
            }}
          >
            <Icon name="plus" />
            New template
          </Button>
        ) : undefined
      }
    >
      <p className="text-sm text-muted-foreground">{help}</p>
      <ListStatus
        query={query}
        loaded={templates !== undefined}
        loading="Loading the document templates"
        failed="The document templates did not load."
      />
      {templates?.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{none}</p>
      ) : null}
      {templates && templates.length > 0 ? (
        <OwnTemplates
          templates={templates}
          canManage={canManage}
          onTask={setTask}
        />
      ) : null}
      {children}
      {query.data?.more === true ? (
        <p className="text-xs text-muted-foreground">
          There are more templates than this list can show.
        </p>
      ) : null}
      {task === null ? null : (
        <TemplateDialog
          owner={owner}
          task={task}
          onClose={() => {
            setTask(null);
          }}
        />
      )}
    </Panel>
  );
}
