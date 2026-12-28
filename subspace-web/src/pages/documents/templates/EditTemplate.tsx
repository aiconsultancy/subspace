import { useState } from "react";

import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import {
  useSaveTemplate,
  useTemplate,
} from "@/integrations/documents/templates.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { NewerTemplate } from "./NewerTemplate.tsx";
import { TemplateDrawer } from "./TemplateDrawer.tsx";
import { emptyTemplate, useTemplateForm } from "./use-template-form.ts";

interface EditTemplateProps {
  readonly id: string;
  readonly caption: string;
  readonly onClose: () => void;
}

/**
 * Edits a template as it was when it opened. A save sends that version, so it
 * never replaces a change that the person has not seen.
 */
export function EditTemplate({ id, caption, onClose }: EditTemplateProps) {
  const query = useTemplate(id);
  const save = useSaveTemplate(id);
  const [opened, setOpened] = useState(query.data);

  if (opened === undefined && query.data) setOpened(query.data);

  const changed = query.data?.version !== opened?.version;
  const stale = changed || isApiError(save.error, "versionConflict");

  const form = useTemplateForm(
    opened ?? emptyTemplate,
    stale ? null : save.error,
  );

  return (
    <TemplateDrawer
      title="Edit template"
      caption={caption}
      form={form}
      ready={opened !== undefined}
      blocked={stale}
      version={opened?.version}
      saving={save.isPending}
      submitLabel="Save template"
      onSave={(text) => {
        if (opened)
          save.mutate(
            { ...text, version: opened.version },
            { onSuccess: onClose },
          );
      }}
      onClose={onClose}
    >
      <ListStatus
        query={query}
        loaded={opened !== undefined}
        loading="Loading the template"
        failed="The template did not load."
      />
      {stale && !save.isPending ? (
        <NewerTemplate
          newer={changed ? query.data : undefined}
          onKeep={() => {
            save.reset();
            setOpened(query.data);
          }}
        />
      ) : null}
    </TemplateDrawer>
  );
}
