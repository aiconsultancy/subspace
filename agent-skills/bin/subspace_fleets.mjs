// The fleets of a person's initiatives, with their IRC servers and channels, from the Subspace API's
// records. subspace_irc.mjs lists these channels and picks a channel's server from them.

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function fold(name) {
  // Match Unicode case folding, including expansions, without the context-sensitive lowercasing of whole words.
  return name.replace(/[^\x00-\x7f]/gu, character => {
    if (character === "ı") return character;
    if (character === "ẞ") return "ss";
    return character.toUpperCase().toLowerCase().replaceAll("ς", "σ");
  }).toLowerCase();
}

function fleetServer(fleet) {
  const host = fleet.irc?.host || fleet.ircHost;
  const port = fleet.irc?.port || fleet.ircPort;
  const tls = Boolean(fleet.irc?.tls ?? fleet.ircTls);
  return host && port ? { host, port, tls } : null;
}

// Where the record names no channel, the installer's standard name stands in, as in the web and desktop
// apps: #<slug>-starbase, #<slug>-command and #<nick> for each active captain.
function fleetChannels(fleet, own) {
  const { slug, agents = [], ships = [] } = fleet;
  const admiral = agents.find(agent => agent.rank === "rearAdmiral" && agent.ircNick);
  const who = admiral ? `the rear admiral, ${admiral.ircNick},` : "the rear admiral";
  const captains = agents.filter(agent => agent.rank === "captain" && agent.ircNick);
  const shipIds = new Set(ships.map(ship => ship.id));
  const captainChannel = captain => captain.shipChannel?.trim() || `#${captain.ircNick}`;
  const standard = [
    { name: fleet.starbaseChannel || (slug && `#${slug}-starbase`),
      about: `Starbase: people and ${who} who answers every message` },
    { name: fleet.commandChannel || (slug && `#${slug}-command`),
      about: "Fleet command: officers coordinate; an officer answers only when named" },
    ...ships.flatMap(ship => {
      const assigned = captains.filter(captain => captain.shipId === ship.id);
      const active = assigned.filter(captain => captain.available !== false);
      const inactive = assigned.filter(captain => captain.available === false).map(captain => captain.ircNick);
      const describe = (name, responders) => {
        const names = responders.map(captain => `captain ${captain.ircNick}`).join(", ");
        const answer = responders.length === 1 ? "answers" : "answer";
        const detail = names ? `${names} ${answer} every message` : "no active captain listed";
        const note = inactive.length ? ` (inactive: ${inactive.join(", ")})` : "";
        return { name, about: `Ship ${ship.name}: ${detail}${note}` };
      };
      if (ship.channel) return [describe(ship.channel, active)];
      return active.map(captain => describe(captainChannel(captain), [captain]));
    }),
    ...captains.filter(captain => captain.available !== false && !shipIds.has(captain.shipId))
      .map(captain => ({ name: captainChannel(captain), about: `Captain ${captain.ircNick} answers every message` })),
  ].filter(({ name }) => name);
  const known = new Set(standard.map(({ name }) => fold(name)));
  const others = own.filter((name, index) => !known.has(fold(name))
    && own.findIndex(other => fold(other) === fold(name)) === index);
  return [...standard, ...others.map(name => ({ name, about: "initiative channel: agents answer only when named" }))];
}

// Each fleet of the initiatives once, as { fleet, server, channels }. An initiative embeds only its own first
// fleet; readFleet(id) reads the others and those it inherits. Its own channels belong to the embedded fleet
// alone, so those of an initiative that only inherits its fleets belong to none.
export async function initiativeFleets(initiatives, readFleet, reference) {
  const embedded = new Map(initiatives.flatMap(({ fleet }) => fleet ? [[fleet.id, fleet]] : []));
  // An older API sends no effectiveFleetIds.
  const ids = new Set(initiatives.flatMap(({ fleet, effectiveFleetIds }) =>
    effectiveFleetIds ?? (fleet ? [fleet.id] : [])));
  const entryFor = fleet => {
    const own = initiatives.filter(initiative => initiative.fleet?.id === fleet.id)
      .flatMap(({ channels }) => channels?.match(/#[^\s,]+/g) ?? []);
    return { fleet, server: fleetServer(fleet), channels: fleetChannels(fleet, own) };
  };
  if (!reference) {
    return Promise.all(Array.from(ids, async id => entryFor(embedded.get(id) ?? await readFleet(id))));
  }

  const key = fold(reference);
  const id = [...ids].find(id => fold(id) === key);
  const uuid = UUID.test(reference);
  let listed = embedded.get(id);
  // Only the API can rule out an organisation-wide ID match for a UUID-shaped slug.
  if (!id && !uuid) {
    listed = [...embedded.values()].find(fleet => ids.has(fleet.id) && fold(fleet.slug ?? "") === key);
  }
  const fleet = listed ?? await readFleet(id ?? (uuid ? reference : key), { allowMissing: !id });
  if (!fleet || (id ? fleet.id !== id : !ids.has(fleet.id))) return [];
  return [entryFor(fleet)];
}

// The distinct servers that may carry the channel: those of the fleets that list it, else of every fleet.
export function serversFor(entries, channel) {
  const carrying = entries.filter(({ channels }) => channels.some(({ name }) => fold(name) === fold(channel)));
  const servers = (carrying.length ? carrying : entries).flatMap(({ server }) => server ?? []);
  return [...new Map(servers.map(server =>
    [JSON.stringify([fold(server.host), server.port, server.tls]), server])).values()];
}
