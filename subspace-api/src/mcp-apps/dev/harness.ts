/**
 * Dev harness: plays an MCP Apps host for the built view. It loads the bundle in a sandboxed
 * iframe under the same strict CSP hosts apply, answers `tools/call` from fictional fixtures and
 * logs everything the view asks the host to do.
 */
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type {
  McpUiHostCapabilities,
  McpUiHostContext,
  McpUiStyles,
} from "@modelcontextprotocol/ext-apps";
import { FixtureServer, scenarios } from "./fixtures";
import type { ShowQuery, ToolResult } from "../ui/types";

declare const __VIEW_HTML__: string;

/** What a strict host allows: inline code and styles, data: images, no network at all. */
const csp =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

const samplePalettes = {
  light: {
    "--color-background-primary": "#faf8f3",
    "--color-background-secondary": "#f0ede4",
    "--color-text-primary": "#2b2a27",
    "--color-text-secondary": "#66645c",
    "--color-border-primary": "#d9d5c8",
    "--color-background-inverse": "#2b2a27",
    "--color-text-inverse": "#faf8f3",
    "--color-ring-primary": "#2f6fb5",
    "--font-sans": "Georgia, 'Times New Roman', serif",
    "--border-radius-md": "8px",
  },
  dark: {
    "--color-background-primary": "#262624",
    "--color-background-secondary": "#30302d",
    "--color-text-primary": "#f3f1ea",
    "--color-text-secondary": "#b0aea5",
    "--color-border-primary": "#45443f",
    "--color-background-inverse": "#f3f1ea",
    "--color-text-inverse": "#262624",
    "--color-ring-primary": "#7fb2ea",
    "--font-sans": "Georgia, 'Times New Roman', serif",
    "--border-radius-md": "8px",
  },
} as const;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const scenarioSelect = element<HTMLSelectElement>("scenario");
const themeSelect = element<HTMLSelectElement>("theme");
const widthSelect = element<HTMLSelectElement>("width");
const paletteBox = element<HTMLInputElement>("palette");
const messageBox = element<HTMLInputElement>("cap-message");
const contextBox = element<HTMLInputElement>("cap-context");
const linksBox = element<HTMLInputElement>("cap-links");
const toolsBox = element<HTMLInputElement>("cap-tools");
const delayBox = element<HTMLInputElement>("delay");
const staleButton = element<HTMLButtonElement>("stale");
const ruleButton = element<HTMLButtonElement>("rule");
const reloadButton = element<HTMLButtonElement>("reload");
const resetButton = element<HTMLButtonElement>("reset");
const frameHost = element<HTMLDivElement>("frame-host");
const log = element<HTMLOListElement>("log");
const modelContext = element<HTMLParagraphElement>("model-context");

for (const scenario of scenarios) scenarioSelect.add(new Option(scenario.label, scenario.id));

let server = new FixtureServer();
let bridge: AppBridge | null = null;
let currentQuery: ShowQuery | null = null;

function write(kind: string, detail: unknown) {
  const item = document.createElement("li");
  const time = new Date().toLocaleTimeString("en-GB");
  const label = document.createElement("strong");
  label.textContent = `${time} ${kind}`;
  const body = document.createElement("code");
  body.textContent = typeof detail === "string" ? detail : JSON.stringify(detail);
  item.append(label, " ", body);
  log.prepend(item);
  while (log.children.length > 60) log.lastElementChild?.remove();
}

function theme() {
  return themeSelect.value === "dark" ? "dark" : "light";
}

function hostContext(): McpUiHostContext {
  const width = Number(widthSelect.value) || undefined;
  return {
    theme: theme(),
    // Hosts may send any subset of the standard variables.
    ...(paletteBox.checked
      ? { styles: { variables: { ...samplePalettes[theme()] } as unknown as McpUiStyles } }
      : {}),
    locale: "en-GB",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: "desktop",
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    containerDimensions: { maxHeight: 4000, ...(width ? { width } : { maxWidth: 900 }) },
    userAgent: "subspace-views-harness",
  };
}

function capabilities(): McpUiHostCapabilities {
  return {
    ...(toolsBox.checked ? { serverTools: {} } : {}),
    logging: {},
    ...(linksBox.checked ? { openLinks: {} } : {}),
    ...(messageBox.checked ? { message: { text: {} } } : {}),
    ...(contextBox.checked ? { updateModelContext: { text: {} } } : {}),
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function answer(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  write("tools/call", { name, arguments: args });
  if (delayBox.checked) await wait(700);
  const result = server.call(name, args);
  write(
    "result",
    result.isError
      ? result.structuredContent
      : (result.structuredContent as { view?: string })?.view,
  );
  return result;
}

function viewDocument() {
  return __VIEW_HTML__.replace(
    "<head>",
    `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`,
  );
}

async function load() {
  const scenario = scenarios.find((item) => item.id === scenarioSelect.value) ?? scenarios[0];
  currentQuery = scenario.query;
  await bridge?.close().catch(() => undefined);
  frameHost.replaceChildren();
  const iframe = document.createElement("iframe");
  iframe.title = "Subspace view";
  iframe.setAttribute("sandbox", "allow-scripts");
  const width = Number(widthSelect.value);
  iframe.style.width = width ? `${width}px` : "100%";
  iframe.style.height = "120px";
  frameHost.append(iframe);

  const next = new AppBridge(
    null,
    { name: "Subspace views harness", version: "1.0.0" },
    capabilities(),
    {
      hostContext: hostContext(),
    },
  );
  bridge = next;
  next.oncalltool = async (params) => (await answer(params.name, params.arguments ?? {})) as never;
  next.onopenlink = async ({ url }) => {
    write("ui/open-link", url);
    if (!linksBox.checked) return { isError: true };
    window.open(url, "_blank", "noopener");
    return {};
  };
  next.onmessage = async (params) => {
    write("ui/message", params.content);
    return {};
  };
  next.onupdatemodelcontext = async (params) => {
    write("ui/update-model-context", params.content);
    const text = Array.isArray(params.content)
      ? params.content.map((block) => ("text" in block ? block.text : "")).join(" ")
      : "";
    modelContext.textContent = text || "(empty)";
    return {};
  };
  next.onsizechange = ({ height, width: reported }) => {
    if (height !== undefined) iframe.style.height = `${Math.ceil(height)}px`;
    write("size-changed", { width: reported, height });
  };
  next.onloggingmessage = (params) => write("log", params);
  next.oninitialized = async () => {
    write("ui/notifications/initialized", "");
    if (scenario.id === "nodata") {
      await next.sendToolResult({
        content: [{ type: "text", text: "NAV-12 · Retry IRC reconnects · In progress" }],
      });
      return;
    }
    if (!currentQuery) return;
    await next.sendToolInput({ arguments: currentQuery });
    if (scenario.id === "loading") return;
    await wait(delayBox.checked ? 900 : 150);
    const result = server.show(currentQuery);
    await next.sendToolResult(result as never);
  };

  // Listen before the document loads: the view sends ui/initialize as soon as it runs. The
  // frame's window proxy stays the same when it navigates to the srcdoc document.
  const target = iframe.contentWindow;
  if (!target) return;
  await next.connect(new PostMessageTransport(target, target));
  iframe.srcdoc = viewDocument();
}

function sendContext() {
  const context = hostContext();
  const frame = frameHost.querySelector("iframe");
  const width = Number(widthSelect.value);
  if (frame) frame.style.width = width ? `${width}px` : "100%";
  void bridge?.sendHostContextChange(context);
  write("host-context-changed", {
    theme: context.theme,
    palette: paletteBox.checked,
    width: width || "full",
  });
  document.documentElement.dataset.theme = theme();
}

scenarioSelect.addEventListener("change", () => void load());
for (const box of [toolsBox, messageBox, contextBox, linksBox])
  box.addEventListener("change", () => void load());
themeSelect.addEventListener("change", sendContext);
paletteBox.addEventListener("change", sendContext);
widthSelect.addEventListener("change", sendContext);
reloadButton.addEventListener("click", () => void load());
resetButton.addEventListener("click", () => {
  server = new FixtureServer();
  modelContext.textContent = "(nothing yet)";
  write("fixtures", "reset");
  void load();
});
staleButton.addEventListener("click", () => {
  const reference =
    currentQuery?.view === "decision" ? String(currentQuery.decisionId) : "D-00042-EXA";
  server.touch(reference);
  write("fixtures", `${reference} edited elsewhere: the next answer from the card is stale`);
});
ruleButton.addEventListener("click", () => {
  const reference =
    currentQuery?.view === "decision" ? String(currentQuery.decisionId) : "D-00043-EXA";
  write(
    "fixtures",
    server.changeRule(reference)
      ? `${reference}'s approval rule changed: the next vote from the card is stale`
      : `${reference} has no approval rule to change`,
  );
});

document.documentElement.dataset.theme = theme();
void load();
