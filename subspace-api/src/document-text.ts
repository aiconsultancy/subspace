import { pdf } from "./file-validation";
import { extractOffice, maximumTextCharacters } from "./office-text";

type Projection = { bytes: Uint8Array; truncated: boolean };
type CacheEntry = { expires: number; projection: Projection };

// Immutable content keys let continuation calls reuse a bounded projection.
// The caller must authorise every read before consulting this cache.
const cache = new Map<string, CacheEntry>();
const maxCacheBytes = 8 * 1024 * 1024;
const cacheEntryOverhead = 256;
let cachedBytes = 0;
const active = new Map<string, Promise<Projection>>();

function evict(key: string, entry: CacheEntry) {
  cachedBytes -= entry.projection.bytes.length + cacheEntryOverhead;
  cache.delete(key);
}

export function cachedDocumentText(key: string) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expires <= Date.now()) {
    evict(key, entry);
    return undefined;
  }
  return entry.projection;
}

async function extractPdf(bytes: Uint8Array) {
  const executable = Bun.which("pdftotext");
  if (!executable) throw new Error("Install Poppler to read PDF text.");
  const limiter = process.platform === "linux" ? Bun.which("prlimit") : null;
  if (process.platform === "linux" && !limiter)
    throw new Error("Install util-linux to read PDF text.");
  const cmd = [
    ...(limiter ? [limiter, "--as=536870912", "--cpu=6", "--"] : []),
    executable,
    "-layout",
    "-enc",
    "UTF-8",
    "-",
    "-",
  ];
  const child = Bun.spawn({
    cmd,
    stdin: new Blob([Buffer.from(bytes)]),
    stdout: "pipe",
    stderr: "ignore",
    env: { LANG: "C.UTF-8" },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill(9);
  }, 5000);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > maximumTextCharacters) {
        truncated = true;
        child.kill(9);
        break;
      }
    }
    if (!truncated) text += decoder.decode();
    const exit = await child.exited;
    if (timedOut || (!truncated && exit !== 0)) throw new Error("PDF text extraction failed.");
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill(9);
    await reader.cancel();
    await child.exited;
  }
  const end = /[\uD800-\uDBFF]/u.test(text.charAt(maximumTextCharacters - 1))
    ? maximumTextCharacters - 1
    : maximumTextCharacters;
  return { text: text.slice(0, end).replaceAll("\f", "\n"), truncated };
}

export function documentText(key: string, contentType: string, bytes: Uint8Array) {
  const cached = cachedDocumentText(key);
  if (cached) return Promise.resolve(cached);
  const running = active.get(key);
  if (running) return running;
  if (active.size >= 2) throw new Error("Document readers are busy.");
  const project = async (): Promise<Projection> => {
    const { text, truncated } =
      contentType === pdf
        ? await extractPdf(bytes)
        : extractOffice(contentType, Buffer.from(bytes));
    const projection = { bytes: new TextEncoder().encode(text.trim() ? text : ""), truncated };
    const size = projection.bytes.length + cacheEntryOverhead;
    while (cachedBytes + size > maxCacheBytes) {
      const oldest = cache.entries().next().value;
      if (!oldest) break;
      evict(...oldest);
    }
    cache.set(key, { projection, expires: Date.now() + 300_000 });
    cachedBytes += size;
    return projection;
  };
  // Defer work until its promise is visible to other callers.
  const result = Promise.resolve()
    .then(project)
    .finally(() => active.delete(key));
  active.set(key, result);
  return result;
}
