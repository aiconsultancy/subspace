import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export async function ask(
  prompt: string,
  hidden = false,
  stdin = process.stdin,
  stderr = process.stderr,
) {
  // Let readline redraw the final question. Print the roster only once.
  const start = hidden ? prompt.length : prompt.lastIndexOf("\n") + 1;
  stderr.write(prompt.slice(0, start));
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: stdin, output: hidden ? muted : stderr, terminal: true });
  const controller = new AbortController();
  reader.once("SIGINT", () => controller.abort());
  reader.once("close", () => controller.abort());
  try {
    return await reader.question(prompt.slice(start), { signal: controller.signal });
  } finally {
    reader.close();
    if (hidden) stderr.write("\n");
  }
}
