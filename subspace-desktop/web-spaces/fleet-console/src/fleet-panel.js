// Fleets in the inspector: the landscape panel, each fleet's connection
// section with Edit and Remove, and the Add / Edit fleet form. HTML builders
// and validation are pure; main.js wires the events.

import { normalizeEndpoint } from "./api.js";
import { cleanName } from "./fleet-store.js";
import { CORS_HELP, connectionHelp, describeConnection, initialConnection, tokenProblem } from "./connection.js";
import { fleetStatus } from "./scene/landscape.js";
import { isSpace, lower, shipCount, universeOf } from "./universe.js";
import { esc } from "./html.js";

const SETTINGS_PATH = "Settings › Spaces › Fleet Console";

const ORIGIN = { settings: "Settings", local: "Added here", api: "Subspace", sample: "Sample" };

/** Validate the form. `existing` lists the other fleets' normalized addresses. */
/** Kept with its address in one Subspace secret of at most 4096 characters. */
const MAX_TOKEN = 1024;

export function validateFleetForm({ name, endpoint, token }, { editing = false, existing = [], universe = "space" } = {}) {
  const errors = {};
  const words = universeOf(universe).words;
  const cleanedName = cleanName(name);
  if (!cleanedName) errors.name = `Give the ${lower(words.fleet)} a name.`;
  const address = normalizeEndpoint(endpoint);
  if (!String(endpoint ?? "").trim()) errors.endpoint = "Enter the Stargate API address.";
  else if (!address.ok) {
    errors.endpoint =
      address.reason === "insecure"
        ? "Use HTTPS, or http://localhost through an SSH tunnel: a web Space cannot reach plain HTTP on other hosts."
        : address.reason === "credentials"
          ? "Leave the user name and password out of the address."
          : "Enter a full address with its scheme, as in https://fleet.example.com";
  } else if (existing.includes(address.url)) errors.endpoint = `This address is already one of your ${lower(words.fleets)}.`;
  const secret = String(token ?? "").trim();
  if (!secret && !editing) errors.token = "Paste the token from stargate api token.";
  else if (secret.length > MAX_TOKEN || /[\u0000-\u001f\u007f]/.test(secret)) errors.token = "That does not look like a Stargate token.";
  const ok = Object.keys(errors).length === 0;
  return { ok, errors, value: ok ? { name: cleanedName, endpoint: address.url, token: secret || null } : null };
}

/** Words for a failed test connection. */
export function describeTestError(error, endpoint) {
  const status = error?.status;
  if (status === 401) return "Stargate refused the token (401). Check it, or create a new one with stargate api token.";
  if (status === 403) return "Stargate refused this network (403). Reach it over your private network: Tailscale, a Cloudflare Tunnel, or an SSH tunnel.";
  if (status === 404) return "No Fleet API at this address (404). Check the address and that Stargate's api block is enabled.";
  if (Number.isInteger(status)) return `Stargate answered ${status}. Check the Stargate VM and Stargate's logs.`;
  const help = connectionHelp(endpoint);
  if (error?.name === "TimeoutError" || error?.name === "AbortError") {
    return `Stargate did not answer within ten seconds. ${help}`;
  }
  return `Cannot reach this address. ${help}${CORS_HELP}`;
}

/** Words for a successful test connection. */
export function describeTestSuccess(fleet, universe = "space") {
  const ships = shipCount(fleet.ships?.length ?? 0, universe);
  return `Connected to “${fleet.name}”: ${ships}, Stargate ${fleet.gateway?.version ?? "unknown"}.`;
}

/** Why adding fleets is not possible here, or null when it is. */
export function addBlocker({ present, capabilities, allowed, universe = "space" }) {
  const words = universeOf(universe).words;
  const [fleet, fleets] = [lower(words.fleet), lower(words.fleets)];
  if (!present) return `Adding ${fleets} needs Subspace: this page is not running inside it. Install Fleet Console as a web Space to add your own ${fleets}.`;
  if (!capabilities.secretsSet) return `This version of Subspace cannot store tokens for more ${fleets} yet. Update Subspace to add ${fleets} here; the ${fleet} in Settings keeps working.`;
  const missing = [!allowed.secrets && "read its saved secrets", !allowed.saveSecrets && "save its own secrets"].filter(Boolean);
  if (missing.length) return `Allow this app to ${missing.join(" and to ")} in ${SETTINGS_PATH}, then try again: Subspace keeps each ${fleet}'s token with this app's secrets.`;
  return null;
}

const host = (endpoint) => {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
};

function fleetRow(fleet, universe) {
  const status = fleetStatus(fleet, universe);
  const dot = status.bad ? "unreachable" : status.busy ? "running" : fleet.state.fleet ? "idle" : "queued";
  const edit = fleet.entry.origin === "local" ? `<button class="mini" type="button" data-fleet-edit="${esc(fleet.id)}" aria-label="Edit ${esc(fleet.name)}">Edit</button>` : "";
  return `<li class="fleet-row"><button class="row" type="button" data-go="fleet" data-fleet="${esc(fleet.id)}"><span class="dot s-${dot}"></span><span class="grow"><b>${esc(fleet.name)}</b><span class="sub mono">${esc(host(fleet.entry.endpoint))}</span></span><span class="tl t-${status.bad ? "red" : "muted"}">${esc(status.text)}</span></button>${edit}</li>`;
}

/** What the Fleets tier says under sample fleets: how to see real ones here. */
export function sampleNote(blocker, universe = "space") {
  const words = universeOf(universe).words;
  return blocker
    ? `These are sample ${lower(words.fleets)}. ${blocker}`
    : `These are sample ${lower(words.fleets)}. Add one, or set the Stargate API address in Settings, to see your own.`;
}

/** The Fleets (L0) panel. */
export function landscapePanel({ fleets, sample, blocker, universe }) {
  const words = universeOf(universe).words;
  const answering = fleets.filter((fleet) => fleet.state.fleet && !fleetStatus(fleet).bad).length;
  return [
    `<header class="ihead"><p class="eyebrow">${isSpace(universe) ? "Fleets · L0 · landscape" : ""}</p><h2 tabindex="-1">${words.fleets}</h2><p class="meta mono">${fleets.length} ${lower(words.fleets)} · ${answering} answering</p></header>`,
    `<section class="sec"><h3>${words.fleets} <span class="n">${fleets.length}</span></h3><ul class="rows">${fleets.map((fleet) => fleetRow(fleet, universe)).join("")}</ul></section>`,
    `<section class="sec"><div class="actions"><button class="btn" type="button" data-fleet-add>Add ${lower(words.fleet)}</button></div>${sample ? `<p class="prog">${esc(sampleNote(blocker, universe))}</p>` : blocker ? `<p class="prog">${esc(blocker)}</p>` : `<p class="prog">Each ${lower(words.fleet)} is one VM running Stargate. The ${lower(words.fleet)} you are inside streams live; the others are read every 30 seconds while this view is open.</p>`}</section>`,
  ].join("");
}

/** The connection section of a fleet's panel, with Edit, Remove and Add. */
export function fleetSection({ fleet, total, sample, confirming, now, universe = "space" }) {
  const words = universeOf(universe).words;
  const status = fleetStatus(fleet, universe);
  const description = describeConnection(fleet.connection, { endpoint: fleet.entry.endpoint, now, universe });
  const token = tokenProblem(fleet.entry.problem, fleet.entry.origin, universe);
  const origin = ORIGIN[fleet.entry.origin] ?? fleet.entry.origin;
  const problem =
    fleet.connection.reason === "no-token"
      ? `<p class="prog warn-text"><b>${esc(token.title)}.</b> ${esc(token.body)}</p>`
      : description.banner && !sample
        ? `<p class="prog${status.bad ? " warn-text" : ""}"><b>${esc(description.banner.title)}.</b> ${esc(description.banner.body)}</p>`
        : "";
  let actions = "";
  if (confirming) {
    actions = `<p class="prog">Remove ${esc(fleet.name)}? Its saved token is deleted too.</p><div class="actions"><button class="btn danger" type="button" data-fleet-remove-confirm="${esc(fleet.id)}">Remove</button><button class="btn" type="button" data-fleet-remove-cancel>Keep it</button></div>`;
  } else if (fleet.entry.origin === "local") {
    actions = `<div class="actions"><button class="btn" type="button" data-fleet-edit="${esc(fleet.id)}">Edit</button><button class="btn" type="button" data-fleet-remove="${esc(fleet.id)}">Remove</button></div>`;
  } else if (fleet.entry.origin === "settings") {
    actions = `<p class="prog">This ${lower(words.fleet)}'s address and token come from ${SETTINGS_PATH}.</p>`;
  } else if (fleet.entry.origin === "api") {
    actions = `<p class="prog">This ${lower(words.fleet)} is assigned to your initiatives in Subspace, which records its address. Its token is set in Subspace Settings › ${words.fleets}.</p>`;
  }
  return `<section class="sec"><h3>Connection</h3><dl class="kv"><dt>Address</dt><dd class="mono">${esc(fleet.entry.endpoint)}</dd><dt>State</dt><dd>${esc(sample ? "Sample data" : description.label)}${status.bad ? "" : fleet.streaming ? " · live stream" : fleet.lastReadAt ? " · read every 30 s" : ""}</dd><dt>From</dt><dd>${esc(origin)}</dd></dl>${problem}${actions}</section>`;
}

/** With a single fleet, Add fleet sits under the heading, where it is seen. */
export function addFleetBar(total, universe) {
  return total === 1 ? `<div class="actions add-bar"><button class="btn" type="button" data-fleet-add>Add ${lower(universeOf(universe).words.fleet)}</button><span class="sub">Watch another Stargate VM beside this one.</span></div>` : "";
}

/** A fleet that cannot be read, in place of its fleet panel. */
export function unreadableFleetPanel({ fleet, total, sample, confirming, now, universe }) {
  return `<header class="ihead"><p class="eyebrow">${isSpace(universe) ? "Fleet · L1 · context" : universeOf(universe).words.fleet}</p><h2 tabindex="-1">${esc(fleet.name)}</h2><p class="meta mono">${esc(host(fleet.entry.endpoint))}</p></header>${addFleetBar(total, universe)}${fleetSection({ fleet, total, sample, confirming, now, universe })}`;
}

/** The Add / Edit fleet form, or why it cannot be used. */
export function fleetForm({ mode, entry, blocker, universe }) {
  const words = universeOf(universe).words;
  const object = lower(words.fleet);
  const add = `Add ${object}`;
  const title = mode === "edit" ? `Edit ${entry.name}` : mode === "settings" ? `The first ${object}` : add;
  const head = `<header class="ihead"><p class="eyebrow">${words.fleets}</p><h2 tabindex="-1">${esc(title)}</h2></header>`;
  if (mode === "settings") {
    return `${head}<section class="sec"><p class="prog">The first ${object}'s address and token are set in ${SETTINGS_PATH}, so the Settings page stays the one place to change them.</p><div class="actions"><button class="btn" type="button" data-fleet-cancel>Done</button></div></section>`;
  }
  if (blocker) {
    return `${head}<section class="sec"><p class="prog">${esc(blocker)}</p><div class="actions"><button class="btn" type="button" data-fleet-cancel>Close</button></div></section>`;
  }
  const editing = mode === "edit";
  const field = (id, label, input, hint) =>
    `<div class="field-row"><label for="fleet-${id}">${label}</label>${input}<p class="field-hint" id="fleet-${id}-hint">${hint}</p><p class="field-error" id="fleet-${id}-error" hidden></p></div>`;
  return `${head}<form class="fleet-form" id="fleet-form" novalidate>
    ${field("name", "Name", `<input id="fleet-name" name="name" type="text" maxlength="60" autocomplete="off" spellcheck="false" value="${esc(editing ? entry.name : "")}" aria-describedby="fleet-name-hint fleet-name-error">`, `What you call this ${object}, such as Main or Lab.`)}
    ${field("endpoint", "Stargate API address", `<input id="fleet-endpoint" name="endpoint" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://fleet.example.com" value="${esc(editing ? entry.endpoint : "")}" aria-describedby="fleet-endpoint-hint fleet-endpoint-error">`, "HTTPS on your private network (Tailscale Serve, a Cloudflare Tunnel), or http://localhost:&lt;port&gt; through an SSH tunnel.")}
    ${field("token", "API token", `<input id="fleet-token" name="token" type="password" autocomplete="off" spellcheck="false" ${editing && entry.token ? 'placeholder="Saved. Leave blank to keep it."' : ""} aria-describedby="fleet-token-hint fleet-token-error">`, editing ? (entry.token ? "Paste a new token to replace the saved one. A new address needs its token again." : "Paste the token for this address.") : "From stargate api token on the Stargate VM. Subspace keeps it with this Space's secrets.")}
    <p class="form-status" id="fleet-status" role="status"></p>
    <div class="actions"><button class="btn" type="button" data-fleet-test>Test connection</button><button class="btn primary" type="submit">${editing ? "Save" : add}</button><button class="btn" type="button" data-fleet-cancel>Cancel</button></div>
  </form>`;
}

export function landscapeTooltip(hit, fleets, universe) {
  if (hit.kind === "hub") return `<b>Subspace</b><span>This desktop, reading ${fleets.length} ${lower(universeOf(universe).words.fleets)}</span>`;
  const fleet = fleets.find((entry) => entry.id === hit.fleet);
  if (!fleet) return "";
  return `<b>${esc(fleet.name)}</b><span>${esc(fleetStatus(fleet, universe).text)}</span><span class="mono">${esc(fleet.entry.endpoint)}</span><em>${isSpace(universe) ? "Click to warp in" : "Click to open"}</em>`;
}

/** What the toolbar pill and banner say: the active fleet inside a fleet, all fleets on the Fleets tier. */
export function fleetConnectionDisplay({ sample, reason, fleets, active, connection, now, universe = "space" }) {
  if (sample) return describeConnection({ ...initialConnection(), status: "sample", reason }, { universe });
  if (fleets) {
    const bad = fleets.filter((fleet) => fleetStatus(fleet, universe).bad).length;
    const live = fleets.length - bad;
    return { label: bad ? `${live} of ${fleets.length} live` : `Live · ${fleets.length} ${lower(universeOf(universe).words.fleets)}`, tone: bad === fleets.length ? "red" : bad ? "yellow" : "green", banner: null };
  }
  const fleet = active;
  if (fleet?.connection.reason === "no-token") {
    const problem = tokenProblem(fleet.entry.problem, fleet.entry.origin, universe);
    return { label: "No token", tone: "red", banner: { title: `${fleet.name}: ${problem.title.charAt(0).toLowerCase()}${problem.title.slice(1)}`, body: problem.body, retry: Boolean(problem.retry) } };
  }
  return describeConnection(connection, { endpoint: active?.entry.endpoint ?? "", now, universe });
}
