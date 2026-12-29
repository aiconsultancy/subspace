import { cn } from "cn";
import { use, useEffect, useEffectEvent, useRef, useState } from "react";

import { refuseStrayFiles } from "@/lib/files/stray-files.ts";
import { previewFailure } from "@/lib/office/errors.ts";

import { closeFileViewer } from "./file-viewer-store.ts";
import { OfficeLoadersContext } from "./office-loaders.ts";
import { ViewerStatus } from "./ViewerStatus.tsx";
import { prepareWordFrame } from "./word-frame.ts";

export interface WordFrameProps {
  readonly blob: Blob;
  readonly title: string;
  /** The drawing failed: too big, unreadable, or null when the previewer did not load. */
  readonly onFailed: (reason: "too-big" | "unreadable" | null) => void;
}

/** What the frame may do: nothing runs; web and mail links open in a new tab. */
const FRAME_SANDBOX =
  "allow-same-origin allow-popups allow-popups-to-escape-sandbox";

/**
 * Draws a Word document with docx-preview into a frame sandboxed without
 * scripts, then makes it inert with the sanitiser. "Preparing…" shows
 * until it is drawn. Escape inside the frame closes the viewer, and a file
 * dropped there is refused.
 */
export function WordFrame({ blob, title, onFailed }: WordFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const fail = useEffectEvent(onFailed);
  const { loadWordPreview } = use(OfficeLoadersContext);

  useEffect(() => {
    const frameDocument = frame.current?.contentDocument ?? null;
    const allowFiles = frameDocument && refuseStrayFiles(frameDocument);
    let live = true;

    // Read through a call: the cleanup can clear it while a render awaits.
    const isLive = () => live;
    let host: HTMLElement | null = null;

    function onFrameKey(event: KeyboardEvent) {
      if (event.key === "Escape") closeFileViewer();
    }

    async function draw(page: Document) {
      try {
        const preview = await loadWordPreview();
        const word = await preview.prepareWord(blob);

        if (!live) return;

        const target = prepareWordFrame(page);

        ({ host } = target);
        await preview.renderAsync(word.bytes, target.content, target.styles, {
          ...preview.options,
        });
        preview.sanitiseDocxDom(page);
        page.addEventListener("keydown", onFrameKey);

        if (isLive()) setReady(true);
      } catch (error) {
        if (isLive()) fail(previewFailure(error));
      }
    }

    if (frameDocument === null) fail("unreadable");
    else void draw(frameDocument);

    return () => {
      live = false;
      frameDocument?.removeEventListener("keydown", onFrameKey);
      allowFiles?.();
      host?.remove();
    };
  }, [blob, loadWordPreview]);

  return (
    <div className="relative size-full">
      <iframe
        ref={frame}
        title={`${title} (Word document)`}
        sandbox={FRAME_SANDBOX}
        className={cn(
          "block size-full border-0",
          ready ? "visible" : "invisible",
        )}
      />
      {ready ? null : (
        <div className="absolute inset-0">
          <ViewerStatus text={`Preparing ${title}…`} />
        </div>
      )}
    </div>
  );
}
