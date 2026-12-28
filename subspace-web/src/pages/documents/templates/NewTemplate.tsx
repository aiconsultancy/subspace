import { useCreateTemplate } from "@/integrations/documents/templates.ts";

import { TemplateDrawer } from "./TemplateDrawer.tsx";
import { emptyTemplate, useTemplateForm } from "./use-template-form.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";

interface NewTemplateProps {
  readonly home: DocumentTemplate["home"];
  readonly caption: string;
  readonly onClose: () => void;
}

export function NewTemplate({ home, caption, onClose }: NewTemplateProps) {
  const create = useCreateTemplate();
  const form = useTemplateForm(emptyTemplate, create.error);

  return (
    <TemplateDrawer
      title="New template"
      caption={caption}
      form={form}
      saving={create.isPending}
      submitLabel="Create template"
      onSave={(text) => {
        create.mutate({ ...text, home }, { onSuccess: onClose });
      }}
      onClose={onClose}
    />
  );
}
