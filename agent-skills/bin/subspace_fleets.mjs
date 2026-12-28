// The fleets of a person's initiatives, with their IRC servers and channels, from the Subspace API's
// records. subspace_irc.mjs lists these channels and picks a channel's server from them.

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
// apps: #<slug>-starbase, #<slug>-command and, for a ship, #<nick of its acting captain>.
function fleetChannels(fleet, own) {
  const { slug, agents = [], ships = [] } = fleet;
  const admiral = agents.find(agent => agent.rank === "rearAdmiral" && agent.ircNick);
  const who = admiral ? `the rear admiral, ${admiral.ircNick},` : "the rear admiral";
  const standard = [
    { name: fleet.starbaseChannel || (slug && `#${slug}-starbase`),
      about: `Starbase: people and ${who} who answers every message` },
    { name: fleet.commandChannel || (slug && `#${slug}-command`),
      about: "Fleet command: officers coordinate; an officer answers only when named" },
    ...ships.map(ship => {
      const captains = agents.filter(agent => agent.rank === "captain" && agent.shipId === ship.id && agent.ircNick);
      const acting = captains.find(agent => agent.available !== false);
      const names = captains.map(agent => `captain ${agent.ircNick}${agent.available === false ? " (inactive)" : ""}`);
      return { name: ship.channel || (acting && `#${acting.ircNick}`),
        about: `Ship ${ship.name}: ${names.join(", ") || "its captain"} answers every message` };
    }),
  ].filter(({ name }) => name);
  const known = new Set(standard.map(({ name }) => fold(name)));
  const others = own.filter((name, index) => !known.has(fold(name))
    && own.findIndex(other => fold(other) === fold(name)) === index);
  return [...standard, ...others.map(name => ({ name, about: "initiative channel: agents answer only when named" }))];
}

// Each fleet of the initiatives once, as { fleet, server, channels }. An initiative embeds only its own first
// fleet; readFleet(id) reads the others and those it inherits. Its own channels belong to the embedded fleet
// alone, so those of an initiative that only inherits its fleets belong to none.
export function initiativeFleets(initiatives, readFleet) {
  const embedded = new Map(initiatives.flatMap(({ fleet }) => fleet ? [[fleet.id, fleet]] : []));
  // An older API sends no effectiveFleetIds.
  const ids = new Set(initiatives.flatMap(({ fleet, effectiveFleetIds }) =>
    effectiveFleetIds ?? (fleet ? [fleet.id] : [])));
  return Promise.all(Array.from(ids, async id => {
    const fleet = embedded.get(id) ?? await readFleet(id);
    const own = initiatives.filter(initiative => initiative.fleet?.id === id)
      .flatMap(({ channels }) => channels?.match(/#[^\s,]+/g) ?? []);
    return { fleet, server: fleetServer(fleet), channels: fleetChannels(fleet, own) };
  }));
}

// The distinct servers that may carry the channel: those of the fleets that list it, else of every fleet.
export function serversFor(entries, channel) {
  const carrying = entries.filter(({ channels }) => channels.some(({ name }) => fold(name) === fold(channel)));
  const servers = (carrying.length ? carrying : entries).flatMap(({ server }) => server ?? []);
  return [...new Map(servers.map(server =>
    [JSON.stringify([fold(server.host), server.port, server.tls]), server])).values()];
}
