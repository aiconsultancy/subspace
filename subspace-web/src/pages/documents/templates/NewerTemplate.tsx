import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { showInView } from "@/lib/focus-in-view.ts";

import { useTypeLabel } from "./use-type-label.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";

interface NewerTemplateProps {
  /** The template as it is now; undefined while it is read. */
  readonly newer: DocumentTemplate | undefined;
  readonly onKeep: () => void;
}

/** Someone else saved the template meanwhile: what they saved, beside the person's edits. */
export function NewerTemplate({ newer, onKeep }: NewerTemplateProps) {
  const labelOf = useTypeLabel();

  return (
    <div ref={showInView}>
      <Callout tone="warning" title="This template changed.">
        Compare your edits with it before you save.
        {newer ? (
          <>
            <details className="my-2">
              <summary className="cursor-pointer">The template now</summary>
              <p>
                {newer.title} · {labelOf(newer.documentTypeId) ?? "No type"}
              </p>
              <pre className="max-h-52 overflow-y-auto wrap-anywhere whitespace-pre-wrap">
                {newer.content}
              </pre>
            </details>
            <Button size="sm" variant="outline" type="button" onClick={onKeep}>
              Keep my edits
            </Button>
          </>
        ) : null}
      </Callout>
    </div>
  );
}
