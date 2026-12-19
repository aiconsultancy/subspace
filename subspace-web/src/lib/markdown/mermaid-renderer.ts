import { isRecord } from "@/lib/is-record.ts";

import {
  getCachedDiagram,
  mermaidCacheKey,
  putCachedDiagram,
  registerMermaidReset,
} from "./mermaid-cache.ts";
import { canRenderMermaid } from "./mermaid-source.ts";

import type { DiagramImage, DiagramLabels } from "./mermaid-cache.ts";
import type { ThemeName } from "@/lib/theme.ts";

export { clearMermaidCache, MERMAID_CACHE_LIMIT } from "./mermaid-cache.ts";

export type { DiagramImage } from "./mermaid-cache.ts";

const framePath = "/assets/mermaid/index.html";
const renderTimeout = 15_000;
const maxSvgLength = 2_000_000;

interface DiagramSvg extends DiagramLabels {
  readonly svg: string;
}

interface WarmFrame {
  readonly frame: HTMLIFrameElement;
  readonly port: MessagePort;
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

let warmFrame: WarmFrame | null = null;
let nextRequestId = 0;

function destroyFrame() {
  if (warmFrame === null) return;

  warmFrame.port.close();
  warmFrame.frame.remove();
  warmFrame = null;
}

registerMermaidReset(destroyFrame);

function isAborted(signal: AbortSignal) {
  return signal.aborted;
}

async function bootFrame(
  signal: AbortSignal,
): Promise<WarmFrame | "aborted" | null> {
  if (warmFrame?.frame.isConnected) return warmFrame;

  destroyFrame();

  const { promise, resolve } = Promise.withResolvers<
    WarmFrame | "aborted" | null
  >();

  const frame = document.createElement("iframe");

  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.className = "pointer-events-none fixed size-px border-0 opacity-0";
  frame.tabIndex = -1;
  frame.src = framePath;

  const timeout = setTimeout(() => {
    cleanup();
    frame.remove();
    resolve(null);
  }, renderTimeout);

  function cleanup() {
    clearTimeout(timeout);
    globalThis.removeEventListener("message", ready);
    signal.removeEventListener("abort", abort);
  }

  function abort() {
    cleanup();
    frame.remove();
    resolve("aborted");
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

    cleanup();
    offeredPort.start();
    warmFrame = { frame, port: offeredPort };
    resolve(warmFrame);
  }

  signal.addEventListener("abort", abort, { once: true });
  globalThis.addEventListener("message", ready);
  document.body.append(frame);

  return promise;
}

async function requestSvg(
  source: string,
  theme: ThemeName,
  signal: AbortSignal,
): Promise<FrameResult> {
  const booted = await bootFrame(signal);

  if (booted === "aborted") return null;

  if (booted === null) return "unavailable";

  const requestId = ++nextRequestId;
  const { port } = booted;
  const { promise, resolve } = Promise.withResolvers<FrameResult>();

  const timeout = setTimeout(() => {
    cleanup();
    destroyFrame();
    resolve(null);
  }, renderTimeout);

  function cleanup() {
    clearTimeout(timeout);
    port.removeEventListener("message", onReply);
    signal.removeEventListener("abort", abort);
  }

  function abort() {
    cleanup();
    // Tear down a mid-flight iframe so the next render never receives a late reply.
    destroyFrame();
    resolve(null);
  }

  function onReply({ data }: MessageEvent<unknown>) {
    if (!isRecord(data) || data["id"] !== requestId) return;

    cleanup();
    resolve(readDiagram(data["diagram"]));
  }

  signal.addEventListener("abort", abort, { once: true });
  port.addEventListener("message", onReply);
  port.postMessage({ id: requestId, source, theme });

  return promise;
}

// A failed startup only affects previews already waiting for this renderer.
const queue = { pending: Promise.resolve(), size: 0, unavailable: false };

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

  const previous = queue.pending;
  const { promise, resolve } = Promise.withResolvers<void>();

  queue.pending = promise;
  queue.size += 1;
  await previous;

  try {
    if (isAborted(signal) || queue.unavailable) return null;

    const queuedHit = getCachedDiagram(key);

    if (queuedHit !== undefined) return queuedHit;

    const diagram = await requestSvg(trimmed, theme, signal);

    signal.throwIfAborted();

    if (diagram === "unavailable") {
      queue.unavailable = true;

      return null;
    }

    if (diagram === null) return null;

    const image = new Image();

    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(diagram.svg)}`;
    await image.decode();

    const result: DiagramImage = {
      url: image.src,
      title: diagram.title,
      description: diagram.description,
    };

    putCachedDiagram(key, result);

    return result;
  } catch {
    return null;
  } finally {
    queue.size -= 1;

    if (queue.size === 0) queue.unavailable = false;

    resolve();
  }
}
