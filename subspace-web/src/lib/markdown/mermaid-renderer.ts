import { isRecord } from "@/lib/is-record.ts";

import { canRenderMermaid } from "./mermaid-source.ts";

import type { ThemeName } from "@/lib/theme.ts";

const framePath = "/assets/mermaid/index.html";
const renderTimeout = 15_000;
const maxSvgLength = 2_000_000;

interface DiagramLabels {
  readonly title: string;
  readonly description: string;
}

interface DiagramSvg extends DiagramLabels {
  readonly svg: string;
}

export interface DiagramImage extends DiagramLabels {
  readonly url: string;
}

function readDiagram(data: unknown): DiagramSvg | null {
  if (!isRecord(data)) return null;

  const { svg, title, description } = data;

  if (
    typeof svg !== "string" ||
    svg.length > maxSvgLength ||
    typeof title !== "string" ||
    typeof description !== "string"
  )
    return null;

  return { svg, title, description };
}

async function requestSvg(
  source: string,
  theme: ThemeName,
  signal: AbortSignal,
  milliseconds: number,
): Promise<DiagramSvg | null> {
  const { promise, resolve } = Promise.withResolvers<DiagramSvg | null>();
  const frame = document.createElement("iframe");

  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.className = "pointer-events-none fixed size-px border-0 opacity-0";
  frame.tabIndex = -1;
  frame.src = framePath;

  let port: MessagePort | undefined;

  const timeout = setTimeout(() => {
    finish(null);
  }, milliseconds);

  function finish(result: DiagramSvg | null) {
    clearTimeout(timeout);
    globalThis.removeEventListener("message", ready);
    signal.removeEventListener("abort", abort);
    port?.close();
    frame.remove();
    resolve(result);
  }

  function abort() {
    finish(null);
  }

  function ready(event: MessageEvent<unknown>) {
    const offeredPort = event.ports[0];

    if (
      event.source !== frame.contentWindow ||
      event.origin !== "null" ||
      event.data !== "mermaid-ready" ||
      offeredPort === undefined
    )
      return;

    globalThis.removeEventListener("message", ready);
    port = offeredPort;
    port.addEventListener(
      "message",
      ({ data }: MessageEvent<unknown>) => {
        finish(readDiagram(data));
      },
      { once: true },
    );
    port.start();
    port.postMessage({ source, theme });
  }

  signal.addEventListener("abort", abort, { once: true });
  globalThis.addEventListener("message", ready);
  document.body.append(frame);

  return promise;
}

// Render one diagram at a time even when several Markdown blocks mount together.
let pending = Promise.resolve();

/** Returns a decoded image URL and its labels. The SVG stays outside the app DOM. */
export async function renderMermaid(
  source: string,
  theme: ThemeName,
  signal: AbortSignal,
): Promise<DiagramImage | null> {
  if (!canRenderMermaid(source)) return null;

  const deadline = performance.now() + renderTimeout;
  const previous = pending;
  const { promise, resolve } = Promise.withResolvers<void>();

  pending = promise;
  await previous;

  try {
    const remaining = deadline - performance.now();

    if (signal.aborted || remaining <= 0) return null;

    const diagram = await requestSvg(source.trim(), theme, signal, remaining);

    signal.throwIfAborted();

    if (diagram === null) return null;

    const image = new Image();

    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(diagram.svg)}`;
    await image.decode();

    return {
      url: image.src,
      title: diagram.title,
      description: diagram.description,
    };
  } catch {
    return null;
  } finally {
    resolve();
  }
}
