/**
 * Builds the MCP Apps view into one self-contained HTML document, with its script and styles
 * inlined and no external requests: dist/mcp-apps/subspace-views.html.
 *
 *   bun run build:mcp-apps              the view
 *   bun run build:mcp-apps --harness    also dist/mcp-apps/harness.html, a fixture host to try it
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const uiDir = join(root, "src", "mcp-apps", "ui");
const devDir = join(root, "src", "mcp-apps", "dev");
const outDir = join(root, "dist", "mcp-apps");
export const viewFile = join(outDir, "subspace-views.html");
const harnessFile = join(outDir, "harness.html");
/** Hosts send the whole document on every resource read; keep it small. */
const maxBytes = 1024 * 1024;

async function bundle(entrypoint: string, define: Record<string, string> = {}) {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "iife",
    minify: true,
    sourcemap: "none",
    define: { "process.env.NODE_ENV": JSON.stringify("production"), ...define },
  });
  if (!result.success) {
    for (const message of result.logs) console.error(message);
    throw new Error(`Couldn't bundle ${relative(root, entrypoint)}.`);
  }
  const outputs = await Promise.all(result.outputs.map((output) => output.text()));
  return outputs.join("\n");
}

/** Text that cannot close the element it is inlined in. */
function inlineScript(code: string) {
  // "<!--" then "<script" would keep the real end tag from closing the element, and neither
  // can be rewritten safely inside every regular expression, so refuse rather than guess.
  if (code.includes("<!--") && /<script/iu.test(code))
    throw new Error("The bundle contains <!-- and <script, which can't be inlined safely.");
  return code.replace(/<\/(script)/giu, "<\\/$1");
}

function inlineStyle(css: string) {
  return css.replace(/<\/(style)/giu, "<\\/$1");
}

function fill(template: string, marker: string, content: string) {
  const parts = template.split(marker);
  if (parts.length !== 2) throw new Error(`The template needs exactly one ${marker}.`);
  return parts.join(content);
}

async function buildView() {
  const [template, script, style] = await Promise.all([
    readFile(join(uiDir, "index.html"), "utf8"),
    bundle(join(uiDir, "main.ts")),
    bundle(join(uiDir, "styles.css")),
  ]);
  const html = fill(
    fill(template, "/* styles.css */", inlineStyle(style.trim())),
    "/* main.ts */",
    inlineScript(script.trim()),
  );
  const bytes = Buffer.byteLength(html);
  if (bytes > maxBytes)
    throw new Error(`The view is ${bytes} bytes; keep it under ${maxBytes} bytes.`);
  return html;
}

async function buildHarness(view: string) {
  const [template, script] = await Promise.all([
    readFile(join(devDir, "harness.html"), "utf8"),
    bundle(join(devDir, "harness.ts"), { __VIEW_HTML__: JSON.stringify(view) }),
  ]);
  return fill(template, "/* harness.ts */", inlineScript(script.trim()));
}

if (import.meta.main) {
  await mkdir(outDir, { recursive: true });
  const view = await buildView();
  await writeFile(viewFile, view);
  const kib = (Buffer.byteLength(view) / 1024).toFixed(1);
  console.log(`Wrote ${relative(root, viewFile)} (${kib} KiB).`);
  if (process.argv.includes("--harness")) {
    await writeFile(harnessFile, await buildHarness(view));
    console.log(`Wrote ${relative(root, harnessFile)}. Open it in a browser to try the view.`);
  }
}
