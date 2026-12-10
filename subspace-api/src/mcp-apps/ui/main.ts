/** Entry point: connect to the host, then draw whatever it sends. */
import { applyDocumentTheme, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { applyHostContext, createApp, hostFor } from "./bridge";
import { Controller } from "./controller";
import { redraw } from "./dom";
import { announcement, render } from "./render";
import type { Clock } from "./text";

const viewRoot = document.getElementById("view") as HTMLElement;
const live = document.getElementById("live") as HTMLElement;

let hostContext: McpUiHostContext = {};

function clock(): Clock {
  const locale =
    hostContext.locale || (typeof navigator !== "undefined" && navigator.language) || "en-GB";
  return { now: new Date(), locale, timeZone: hostContext.timeZone };
}

const app = createApp();
const controller = new Controller(hostFor(app));
const context = { controller, clock };
let spoken = "";

function draw() {
  const state = controller.state;
  const focus = state.screen.kind === "frame" ? state.screen.frame.focus : null;
  redraw(viewRoot, render(state, context), focus);
  controller.focusApplied();
  const words = announcement(state);
  if (words !== spoken) {
    spoken = words;
    live.textContent = words;
  }
}

controller.subscribe(draw);

function updateContext(next: McpUiHostContext) {
  hostContext = { ...hostContext, ...next };
  applyHostContext(next);
  followSystemTheme();
  draw();
}

// Until the host names a theme, follow the system's.
const systemDark = window.matchMedia?.("(prefers-color-scheme: dark)");
function followSystemTheme() {
  if (!hostContext.theme) applyDocumentTheme(systemDark?.matches ? "dark" : "light");
}
followSystemTheme();
systemDark?.addEventListener?.("change", followSystemTheme);

// Handlers go in before connecting, so nothing the host sends early is missed.
app.ontoolinput = (params) => controller.receiveInput(params.arguments);
app.ontoolresult = (result) => controller.receiveResult(result);
app.ontoolcancelled = () => controller.receiveCancelled();
app.onhostcontextchanged = (next) => updateContext(next);
app.onteardown = async () => ({});

// Relative times and the chat window's end move on; redraw now and then, but never mid-typing.
setInterval(() => {
  if (!(document.activeElement instanceof HTMLTextAreaElement)) draw();
}, 60_000);

draw();

if (window.parent === window) {
  controller.receiveResult(null);
} else {
  app
    .connect()
    .then(() => updateContext(app.getHostContext() ?? {}))
    .catch(() => controller.receiveResult(null));
}
