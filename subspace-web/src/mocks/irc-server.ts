import { Batches, isBatch, joinMultiline } from "@/lib/irc/batches.ts";
import { formatMessage, parseMessage } from "@/lib/irc/message.ts";
import { foldName } from "@/lib/irc/names.ts";
import { reactTag, unreactTag } from "@/lib/irc/read-line.ts";

import type { IrcMessage, Tags } from "@/lib/irc/message.ts";

/** Something that was said or done in a channel. */
export interface ChatRecord {
  readonly channel: string;
  readonly nick: string;
  readonly command: "NOTICE" | "PRIVMSG" | "TAGMSG" | "TOPIC";
  readonly text: string;
  readonly tags: Tags;
  /** In milliseconds. */
  readonly time: number;
}

interface StoredRecord extends ChatRecord {
  readonly id: string;
}

/** Why a connection may not say something in a channel; null when it may. */
export type RefuseMessage = (message: IrcMessage) => string | null;

interface Connection {
  readonly send: (line: string) => void;
  readonly refuse: RefuseMessage;
  readonly channels: Set<string>;
  /** Null until it has signed in. */
  account: string | null;
}

const serverName = "irc.example.test";

/** What a fleet's IRC server offers. */
export const fleetCapabilities =
  "account-tag away-notify batch draft/chathistory draft/event-playback draft/multiline=max-bytes=4096,max-lines=100 draft/read-marker echo-message labeled-response message-tags sasl=PLAIN server-time standard-replies";

const iso = (time: number) => new Date(time).toISOString();

/** The tags a client may set, which the server passes on. */
const clientTags = ({ tags }: IrcMessage): Tags =>
  Object.fromEntries([...tags].filter(([key]) => key.startsWith("+")));

/** An IRC line with who it comes from, which goes after its tags. */
function lineFrom(
  source: string,
  command: string,
  params: readonly string[],
  tags: Tags,
) {
  const [, section = "", rest = ""] =
    /^(@\S+ )?(.*)$/su.exec(formatMessage(command, params, tags)) ?? [];

  return `${section}:${source} ${rest}`;
}

/** Tells one connection of a record; `more` is what only that one should know. */
function deliver(connection: Connection, record: StoredRecord, more: Tags) {
  const { nick, command, channel, text, id, time } = record;

  const send = (name: string, params: readonly string[], tags: Tags) => {
    connection.send(
      lineFrom(`${nick}!${nick}@example.test`, name, params, tags),
    );
  };

  const tags: Tags = {
    ...record.tags,
    ...more,
    account: nick,
    msgid: id,
    time: iso(time),
  };

  if (command === "TAGMSG") send(command, [channel], tags);
  else if (text.includes("\n")) {
    send("BATCH", [`+${id}`, "draft/multiline", channel], tags);

    for (const piece of text.split("\n"))
      send(command, [channel, piece], { batch: id });

    send("BATCH", [`-${id}`], more["batch"] ? { batch: more["batch"] } : {});
  } else send(command, [channel, text], tags);
}

/**
 * A stand-in for a fleet's IRC server: it speaks as much of the protocol as
 * the web app uses, keeps everything in memory, and lets in whoever has a
 * password it issued. Mock mode, the demo and tests talk to it over a WebSocket.
 */
export class FakeIrcServer {
  private readonly connections = new Set<Connection>();
  private readonly records: StoredRecord[] = [];
  private readonly topics = new Map<string, string>();
  private readonly people = new Map<string, readonly string[]>();
  /** The folded nicks of those who are away. */
  private readonly away = new Set<string>();
  private readonly readMarkers = new Map<string, number>();
  private readonly passwords = new Map<string, string>();
  private issued = 0;

  public issuePassword(account: string) {
    this.issued += 1;

    const password = `mock-password-${this.issued}`;

    this.passwords.set(password, account);

    return password;
  }

  /** Opens a channel with a topic and the people who are always there. */
  public openChannel(name: string, topic: string, people: readonly string[]) {
    this.topics.set(foldName(name), topic);
    this.people.set(foldName(name), people);
  }

  /** Someone goes away, or comes back. */
  public setAway(nick: string, away: boolean) {
    if (away) this.away.add(foldName(nick));
    else this.away.delete(foldName(nick));

    for (const connection of this.connections)
      connection.send(
        `:${nick}!${nick}@example.test AWAY${away ? " :Away" : ""}`,
      );
  }

  /** Records what someone says, tells everyone in the channel, and returns its ID. */
  public say(record: ChatRecord) {
    return this.publish(record, null, undefined).id;
  }

  public connect(
    send: (line: string) => void,
    refuse: RefuseMessage = () => null,
  ) {
    const connection: Connection = {
      send,
      refuse,
      channels: new Set(),
      account: null,
    };

    const batches = new Batches();

    this.connections.add(connection);

    return {
      receive: (line: string) => {
        const message = parseMessage(line);
        const whole = message === null ? null : batches.take(message);

        if (whole !== null)
          this.answer(
            connection,
            isBatch(whole) ? joinMultiline(whole) : whole,
          );
      },
      close: () => {
        this.connections.delete(connection);
      },
    };
  }

  private answer(connection: Connection, message: IrcMessage) {
    const { command, params } = message;
    const { account } = connection;

    const reply = (name: string, ...rest: readonly string[]) => {
      connection.send(`:${serverName} ${formatMessage(name, rest)}`);
    };

    if (command === "PING") reply("PONG", serverName, params[0] ?? "");
    else if (account === null) this.signIn(connection, message, reply);
    else if (command === "CAP") {
      reply("001", account, "Welcome to the mock server");
      reply(
        "005",
        account,
        "CASEMAPPING=ascii",
        "CHATHISTORY=1000",
        "are supported by this server",
      );
    } else if (command === "JOIN")
      for (const channel of (params[0] ?? "").split(","))
        this.join(connection, account, channel, reply);
    else if (command === "CHATHISTORY") this.history(connection, params);
    else if (command === "WHO") this.who(account, params[0] ?? "", reply);
    else if (command === "MARKREAD")
      this.markRead(account, params[0] ?? "", params[1] ?? "");
    else if (
      (command === "PRIVMSG" || command === "NOTICE" || command === "TAGMSG") &&
      connection.channels.has(foldName(params[0] ?? ""))
    )
      this.hear(connection, account, command, message);
  }

  /** Passes on what a connection says in a channel, or refuses it. */
  private hear(
    connection: Connection,
    account: string,
    command: "NOTICE" | "PRIVMSG" | "TAGMSG",
    message: IrcMessage,
  ) {
    const [channel = "", text = ""] = message.params;
    const label = message.tags.get("label");
    const reason = connection.refuse(message);

    if (reason === null)
      this.publish(
        {
          channel,
          nick: account,
          command,
          text: command === "TAGMSG" ? "" : text,
          tags: clientTags(message),
          time: Date.now(),
        },
        connection,
        label,
      );
    else
      connection.send(
        lineFrom(
          serverName,
          "FAIL",
          [command, "CANNOT_SEND", channel, reason],
          label === undefined ? {} : { label },
        ),
      );
  }

  private signIn(
    connection: Connection,
    { command, params }: IrcMessage,
    reply: (name: string, ...rest: readonly string[]) => void,
  ) {
    const [first = "", second = ""] = params;

    if (command === "CAP" && first === "LS")
      reply("CAP", "*", "LS", fleetCapabilities);
    else if (command === "CAP" && first === "REQ")
      reply("CAP", "*", "ACK", second);
    else if (command === "AUTHENTICATE" && first === "PLAIN")
      connection.send("AUTHENTICATE +");
    else if (command === "AUTHENTICATE") {
      const [, account = "", password = ""] = atob(first).split("\0");

      if (this.passwords.get(password) === account) {
        connection.account = account;
        reply(
          "900",
          "*",
          account,
          account,
          `You are now signed in as ${account}`,
        );
        reply("903", "*", "Authentication successful");
      } else reply("904", "*", "Authentication failed");
    }
  }

  private join(
    connection: Connection,
    account: string,
    channel: string,
    reply: (name: string, ...rest: readonly string[]) => void,
  ) {
    const key = foldName(channel);
    const people = new Set([...(this.people.get(key) ?? []), account]);

    // As the real server, which says nothing to someone who is already in.
    if (connection.channels.has(key)) return;

    connection.channels.add(key);
    connection.send(`:${account}!${account}@example.test JOIN ${channel}`);
    reply("332", account, channel, this.topics.get(key) ?? "");
    reply("353", account, "=", channel, [...people].join(" "));
    reply("366", account, channel, "End of NAMES list");

    const marker = this.readMarkers.get(`${account} ${key}`);

    reply(
      "MARKREAD",
      channel,
      marker === undefined ? "*" : `timestamp=${iso(marker)}`,
    );
  }

  private who(
    account: string,
    channel: string,
    reply: (name: string, ...rest: readonly string[]) => void,
  ) {
    for (const nick of this.people.get(foldName(channel)) ?? []) {
      const flag = this.away.has(foldName(nick)) ? "G" : "H";

      reply(
        "352",
        account,
        channel,
        nick,
        "example.test",
        serverName,
        nick,
        flag,
        `0 ${nick}`,
      );
    }

    reply("315", account, channel, "End of WHO list");
  }

  private markRead(account: string, channel: string, marker: string) {
    const key = `${account} ${foldName(channel)}`;
    const time = Date.parse(marker.replace("timestamp=", ""));

    if (time <= (this.readMarkers.get(key) ?? 0)) return;

    this.readMarkers.set(key, time);

    for (const connection of this.connections)
      if (connection.account === account)
        connection.send(
          `:${serverName} MARKREAD ${channel} timestamp=${iso(time)}`,
        );
  }

  private publish(
    record: ChatRecord,
    from: Connection | null,
    label: string | undefined,
  ) {
    const stored = { ...record, id: `message-${this.records.length + 1}` };

    if (record.command === "TOPIC")
      this.topics.set(foldName(record.channel), record.text);

    // Typing is told to those who are here, and then forgotten.
    if (
      record.command !== "TAGMSG" ||
      reactTag in record.tags ||
      unreactTag in record.tags
    )
      this.records.push(stored);

    for (const connection of this.connections)
      if (connection.channels.has(foldName(record.channel)))
        deliver(
          connection,
          stored,
          connection === from && label !== undefined ? { label } : {},
        );

    return stored;
  }

  private history(connection: Connection, params: readonly string[]) {
    const [subcommand = "", channel = "", selector = "", limit = ""] = params;
    const [kind, value = ""] = selector.split("=");

    const point =
      kind === "msgid"
        ? this.records.find(({ id }) => id === value)?.time
        : Date.parse(value);

    const records = this.records
      .filter(
        (record) =>
          foldName(record.channel) === foldName(channel) &&
          (selector === "*" ||
            // Of a message it does not have, the server knows nothing.
            (point !== undefined &&
              (subcommand === "BEFORE"
                ? record.time < point
                : record.time > point))),
      )
      .toSorted((a, b) => a.time - b.time)
      .slice(-Number(limit));

    connection.send(`:${serverName} BATCH +history chathistory ${channel}`);

    for (const record of records)
      deliver(connection, record, { batch: "history" });

    connection.send(`:${serverName} BATCH -history`);
  }
}
