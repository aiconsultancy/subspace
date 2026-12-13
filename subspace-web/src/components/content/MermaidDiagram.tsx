import { useEffect, useId, useState, useSyncExternalStore } from "react";

import { renderMermaid } from "@/lib/markdown/mermaid-renderer.ts";
import { themeStore } from "@/lib/theme.ts";

import type { ReactNode } from "react";
import type { DiagramImage } from "@/lib/markdown/mermaid-renderer.ts";
import type { ThemeName } from "@/lib/theme.ts";

export interface MermaidDiagramProps {
  readonly source: string;
  /** A bare Markdown file can fall back to ordinary Markdown on error. */
  readonly fallback?: ReactNode;
  /** Inline blocks have a disclosure. File previews have a toolbar toggle. */
  readonly showDisclosure?: boolean;
}

interface Result {
  readonly source: string;
  readonly theme: ThemeName;
  readonly image: DiagramImage | null;
}

/** Render a Mermaid block without showing its source while the image loads. */
export function MermaidDiagram({
  source,
  fallback,
  showDisclosure = true,
}: MermaidDiagramProps) {
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
  );

  const [result, setResult] = useState<Result>();
  const descriptionId = useId();

  useEffect(() => {
    const controller = new AbortController();

    async function update() {
      const image = await renderMermaid(source, theme, controller.signal);

      if (!controller.signal.aborted) setResult({ source, theme, image });
    }

    void update();

    return () => {
      controller.abort();
    };
  }, [source, theme]);

  const image =
    result?.source === source && result.theme === theme
      ? result.image
      : undefined;

  let preview: ReactNode;

  if (image === undefined) {
    preview = (
      <output className="flex items-center gap-2 text-sm text-muted-foreground">
        <span
          aria-hidden="true"
          className="size-4 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin"
        />
        Rendering diagram…
      </output>
    );
  } else if (image === null) {
    preview = fallback ?? (
      <output className="text-sm text-muted-foreground">
        The diagram could not be rendered.
      </output>
    );
  } else {
    preview = (
      <>
        <img
          className="max-w-none"
          src={image.url}
          alt={image.title || "Mermaid diagram"}
          aria-describedby={
            image.description === "" ? undefined : descriptionId
          }
        />
        {image.description === "" ? null : (
          <span id={descriptionId} className="sr-only">
            {image.description}
          </span>
        )}
      </>
    );
  }

  return (
    <figure className="my-3 min-w-0">
      <div
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Name the scroll area without adding a landmark for each diagram.
        role="group"
        aria-label="Diagram preview"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Let keyboard users scroll wide diagrams.
        tabIndex={0}
        data-scrolls=""
        className="overflow-x-auto rounded-md border border-line bg-card p-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        {preview}
      </div>
      {showDisclosure && result !== undefined ? (
        <details className="mt-1 text-sm text-muted-foreground">
          <summary className="w-fit cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring">
            Diagram source
          </summary>
          <pre
            aria-label="Diagram source code"
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Name the native code block's scroll area.
            role="group"
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Let keyboard users scroll diagram source.
            tabIndex={0}
            className="my-2 overflow-auto text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
            data-scrolls=""
          >
            <code>{image === undefined ? "Rendering diagram…" : source}</code>
          </pre>
        </details>
      ) : null}
    </figure>
  );
}
