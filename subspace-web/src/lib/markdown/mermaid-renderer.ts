import { publicPath } from "@/lib/base-path.ts";
import { isRecord } from "@/lib/is-record.ts";

import {
  getCachedDiagram,
  getMermaidCacheGeneration,
  mermaidCacheKey,
  putCachedDiagram,
} from "./mermaid-cache.ts";
import { registerMermaidReset } from "./mermaid-reset.ts";
import { canRenderMermaid } from "./mermaid-source.ts";

import type { DiagramImage, DiagramLabels } from "./mermaid-cache.ts";
import type { ThemeName } from "@/lib/theme.ts";

export {
  MERMAID_CACHE_LIMIT,
  MERMAID_CACHE_MAX_BYTES,
} from "./mermaid-cache.ts";

export { clearMermaidCache } from "./mermaid-reset.ts";

export type { DiagramImage } from "./mermaid-cache.ts";

const framePath = "/assets/mermaid/index.html";
const renderTimeout = 15_000;
const maxSvgLength = 2_000_000;

interface DiagramSvg extends DiagramLabels {
  readonly svg: string;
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

type FrameResult = DiagramSvg | "unavailable" | null;

let activeReset = new AbortController();

function abortActiveRenders() {
  activeReset.abort();
  activeReset = new AbortController();
}

registerMermaidReset(abortActiveRenders);

function isAborted(signal: AbortSignal) {
  return signal.aborted;
}

/**
 * Renders one diagram inside a dedicated opaque-origin sandboxed iframe so
 * untrusted Mermaid input can never observe or forge any other diagram.
 */
async function requestSvg(
  source: string,
  theme: ThemeName,
  signal: AbortSignal,
  resetSignal: AbortSignal,
): Promise<FrameResult> {
  if (signal.aborted || resetSignal.aborted) return null;

  const { promise, resolve } = Promise.withResolvers<FrameResult>();
  const frame = document.createElement("iframe");

  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.className = "pointer-events-none fixed size-px border-0 opacity-0";
  frame.tabIndex = -1;
  frame.src = publicPath(framePath);

  let channelPort: MessagePort | null = null;

  let timeout = setTimeout(() => {
    finish("unavailable");
  }, renderTimeout);

  function finish(result: FrameResult) {
    clearTimeout(timeout);
    globalThis.removeEventListener("message", onReady);
    signal.removeEventListener("abort", onAbort);
    resetSignal.removeEventListener("abort", onAbort);

    if (channelPort !== null) {
      channelPort.removeEventListener("message", onReply);
      channelPort.close();
      channelPort = null;
    }

    frame.remove();
    resolve(result);
  }

  function onAbort() {
    finish(null);
  }

  function onReply({ data }: MessageEvent<unknown>) {
    finish(readDiagram(data));
  }

  function onReady(event: MessageEvent<unknown>) {
    const port = event.ports[0];

    if (
      event.source !== frame.contentWindow ||
      event.origin !== "null" ||
      event.data !== "mermaid-ready" ||
      port === undefined
    )
      return;

    clearTimeout(timeout);
    timeout = setTimeout(() => {
      finish(null);
    }, renderTimeout);
    globalThis.removeEventListener("message", onReady);
    channelPort = port;
    port.addEventListener("message", onReply, { once: true });
    port.start();
    port.postMessage({ source, theme });
  }

  signal.addEventListener("abort", onAbort, { once: true });
  resetSignal.addEventListener("abort", onAbort, { once: true });
  globalThis.addEventListener("message", onReady);
  document.body.append(frame);

  return promise;
}

// A failed startup only affects previews already waiting for this renderer.
const queue = { pending: Promise.resolve(), size: 0, unavailable: false };

async function runDecode(
  image: HTMLImageElement,
  resolve: (value: boolean) => void,
) {
  try {
    await image.decode();
    resolve(true);
  } catch {
    resolve(false);
  }
}

async function decodeImage(
  image: HTMLImageElement,
  signal: AbortSignal,
  resetSignal: AbortSignal,
): Promise<boolean> {
  if (isAborted(signal) || isAborted(resetSignal)) return false;

  const { promise, resolve } = Promise.withResolvers<boolean>();

  function onAbort() {
    resolve(false);
  }

  signal.addEventListener("abort", onAbort, { once: true });
  resetSignal.addEventListener("abort", onAbort, { once: true });
  void runDecode(image, resolve);

  try {
    return await promise;
  } finally {
    signal.removeEventListener("abort", onAbort);
    resetSignal.removeEventListener("abort", onAbort);
  }
}

/** Returns a decoded image URL and its labels. The SVG stays outside the app DOM. */
export async function renderMermaid(
  source: string,
  theme: ThemeName,
  signal: AbortSignal,
): Promise<DiagramImage | null> {
  if (!canRenderMermaid(source) || isAborted(signal)) return null;

  const trimmed = source.trim();
  const key = mermaidCacheKey(trimmed, theme);
  const cached = getCachedDiagram(key);

  if (cached !== undefined) return cached;

  const generation = getMermaidCacheGeneration();
  const resetSignal = activeReset.signal;
  const previous = queue.pending;
  const { promise, resolve } = Promise.withResolvers<void>();

  queue.pending = promise;
  queue.size += 1;
  await previous;

  try {
    if (
      isAborted(signal) ||
      isAborted(resetSignal) ||
      generation !== getMermaidCacheGeneration() ||
      queue.unavailable
    )
      return null;

    const queuedHit = getCachedDiagram(key);

    if (queuedHit !== undefined) return queuedHit;

    const diagram = await requestSvg(trimmed, theme, signal, resetSignal);

    if (
      isAborted(signal) ||
      isAborted(resetSignal) ||
      generation !== getMermaidCacheGeneration()
    )
      return null;

    if (diagram === "unavailable") {
      queue.unavailable = true;

      return null;
    }

    if (diagram === null) return null;

    const image = new Image();

    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(diagram.svg)}`;

    const decoded = await decodeImage(image, signal, resetSignal);

    if (
      !decoded ||
      isAborted(signal) ||
      isAborted(resetSignal) ||
      generation !== getMermaidCacheGeneration()
    )
      return null;

    const result: DiagramImage = {
      url: image.src,
      title: diagram.title,
      description: diagram.description,
    };

    putCachedDiagram(key, result, generation);

    return result;
  } catch {
    return null;
  } finally {
    queue.size -= 1;

    if (queue.size === 0) queue.unavailable = false;

    resolve();
  }
}
