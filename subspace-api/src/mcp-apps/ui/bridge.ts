/**
 * The host connection, through the official MCP Apps SDK (`@modelcontextprotocol/ext-apps`).
 * It speaks the stable `io.modelcontextprotocol/ui` protocol over `postMessage`: `ui/initialize`,
 * tool input and result notifications, host context changes, size changes, `tools/call`,
 * `ui/open-link`, `ui/message` and `ui/update-model-context`.
 */
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { Host, HostCapabilities } from "./controller";
import type { ToolResult } from "./types";

export const appInfo = { name: "Subspace views", version: "1.0.0" };

/** A host capability counts when present; when it lists modalities, text must be among them. */
function acceptsText(capability: object | undefined) {
  if (!capability) return false;
  return Object.keys(capability).length === 0 || "text" in capability;
}

export function capabilitiesOf(capabilities: McpUiHostCapabilities | undefined): HostCapabilities {
  return {
    tools: !!capabilities?.serverTools,
    links: !!capabilities?.openLinks,
    message: acceptsText(capabilities?.message),
    modelContext: acceptsText(capabilities?.updateModelContext),
  };
}

export function createApp() {
  return new App(appInfo, {}, { autoResize: true, webMcpBridge: false });
}

export function hostFor(app: App): Host {
  return {
    capabilities: () => capabilitiesOf(app.getHostCapabilities()),
    callTool: async (name, args) =>
      (await app.callServerTool({ name, arguments: args })) as ToolResult,
    openLink: async (url) => !(await app.openLink({ url })).isError,
    sendMessage: async (text) =>
      !(await app.sendMessage({ role: "user", content: [{ type: "text", text }] })).isError,
    updateModelContext: async (text) => {
      await app.updateModelContext({ content: [{ type: "text", text }] });
    },
  };
}

/** Apply the host's theme, style variables, fonts and safe area to the document. */
export function applyHostContext(context: McpUiHostContext) {
  const root = document.documentElement;
  if (context.theme === "light" || context.theme === "dark") applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
  if (context.platform) root.dataset.platform = context.platform;
  const insets = context.safeAreaInsets;
  if (insets)
    for (const side of ["top", "right", "bottom", "left"] as const)
      root.style.setProperty(`--safe-${side}`, `${Math.max(0, insets[side])}px`);
}
