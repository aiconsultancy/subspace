import { isRecord } from "@/lib/is-record.ts";

import { canRenderMermaid } from "./mermaid-source.ts";

import type { ThemeName } from "@/lib/theme.ts";

const framePath = "/assets/mermaid/index.html";
const renderTimeout = 15_000;
const maxSvgLength = 2_000_000;

/** Maximum number of rendered diagram images retained in the session LRU cache. */
export const MERMAID_CACHE_LIMIT = 64;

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

const svgCache = new Map<string, DiagramImage>();
let warmFrame: WarmFrame | null = null;
let nextRequestId = 0;

function cacheKey(source: string, theme: ThemeName) {
  return `${theme}\0${source}`;
}

function getCached(key: string): DiagramImage | undefined {
  const hit = svgCache.get(key);

  if (hit === undefined) return undefined;

  // Refresh recency for LRU ordering.
  svgCache.delete(key);
  svgCache.set(key, hit);

  return hit;
}

function putCached(key: string, image: DiagramImage) {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  } else if (svgCache.size >= MERMAID_CACHE_LIMIT) {
    const oldest = svgCache.keys().next().value;

    if (oldest !== undefined) svgCache.delete(oldest);
  }

  svgCache.set(key, image);
}

function destroyFrame() {
  if (warmFrame === null) return;

  warmFrame.port.close();
  warmFrame.frame.remove();
  warmFrame = null;
}

/**
 * Clears cached Mermaid SVG images and tears down the warm sandboxed iframe.
 * Registered with `accessResets` so tenant-scoped diagrams never persist
 * across access changes or sign-out.
 */
export function clearMermaidCache() {
  svgCache.clear();
  destroyFrame();
}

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
  const key = cacheKey(trimmed, theme);
  const cached = getCached(key);

  if (cached !== undefined) return cached;

  const previous = queue.pending;
  const { promise, resolve } = Promise.withResolvers<void>();

  queue.pending = promise;
  queue.size += 1;
  await previous;

  try {
    if (isAborted(signal) || queue.unavailable) return null;

    const queuedHit = getCached(key);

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

    putCached(key, result);

    return result;
  } catch {
    return null;
  } finally {
    queue.size -= 1;

    if (queue.size === 0) queue.unavailable = false;

    resolve();
  }
}
