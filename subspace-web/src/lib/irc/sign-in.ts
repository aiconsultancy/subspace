import { toBase64 } from "@/lib/pairing/encoding.ts";

import { formatMessage } from "./message.ts";

import type { IrcMessage } from "./message.ts";

/** An account and the short-lived password the API issued for it. */
export interface Credential {
  readonly account: string;
  readonly password: string;
}

/** What the client cannot work without; every fleet's IRC server has them. */
const required = [
  "account-tag",
  "batch",
  "draft/chathistory",
  "echo-message",
  "labeled-response",
  "message-tags",
  "sasl",
  "server-time",
];

const optional = [
  "away-notify",
  "draft/event-playback",
  "draft/multiline",
  "draft/read-marker",
  "standard-replies",
];

/** `AUTHENTICATE` carries at most this many characters at once. */
const chunkLength = 400;

/** The SASL PLAIN answer: the account, the account again and the password. */
function plainAnswer({ account, password }: Credential) {
  const bytes = new TextEncoder().encode(
    [account, account, password].join("\0"),
  );

  const answer = toBase64(bytes);
  const chunks = answer.match(new RegExp(`.{1,${chunkLength}}`, "gu")) ?? [];

  // A last chunk of the full length needs an empty one after it.
  return answer.length % chunkLength === 0 ? [...chunks, "+"] : chunks;
}

/**
 * How signing in stands after a message. Until the server accepts the
 * account it must not register the connection.
 */
export type SignInStep = { readonly refused: string } | "accepted" | "pending";

/** Agrees the capabilities and signs in, before the server registers us. */
export class SignIn {
  /** The capabilities the server agreed, with the value it offered. */
  public readonly capabilities = new Map<string, string>();
  private readonly offered = new Map<string, string>();
  private readonly send: (line: string) => void;
  private credential: Credential | null;

  public constructor(credential: Credential, send: (line: string) => void) {
    this.credential = credential;
    this.send = send;
  }

  public start() {
    const account = this.credential?.account ?? "";

    this.send("CAP LS 302");
    this.send(formatMessage("NICK", [account]));
    this.send(formatMessage("USER", [account, "0", "*", account]));
  }

  /** Follows the messages of a sign-in; the rest leave it `pending`. */
  public receive({ command, params }: IrcMessage): SignInStep {
    switch (command) {
      case "CAP": {
        return this.capability(params[1] ?? "", params.slice(2));
      }

      case "AUTHENTICATE": {
        return this.answer();
      }

      case "903":
      case "907": {
        this.send("CAP END");

        return "accepted";
      }

      case "902":
      case "904":
      case "905":
      case "906": {
        return { refused: "The chat server did not accept the sign-in." };
      }

      default: {
        return "pending";
      }
    }
  }

  private capability(
    subcommand: string,
    params: readonly string[],
  ): SignInStep {
    const names = (params.at(-1) ?? "").split(" ").filter(Boolean);

    if (subcommand === "LS") {
      for (const name of names) {
        const [capability = "", ...value] = name.split("=");

        this.offered.set(capability, value.join("="));
      }

      // More lines follow one marked with an asterisk.
      return params.length > 1 ? "pending" : this.request();
    }

    if (subcommand === "ACK") {
      for (const name of names)
        this.capabilities.set(name, this.offered.get(name) ?? "");

      this.send("AUTHENTICATE PLAIN");
    }

    return subcommand === "NAK"
      ? { refused: "The chat server refused the features the web app needs." }
      : "pending";
  }

  private request(): SignInStep {
    if (!required.every((name) => this.offered.has(name)))
      return { refused: "The chat server lacks features the web app needs." };

    const wanted = [
      ...required,
      ...optional.filter((name) => this.offered.has(name)),
    ].toSorted();

    this.send(`CAP REQ :${wanted.join(" ")}`);

    return "pending";
  }

  /** Gives the password once, then forgets it. */
  private answer(): SignInStep {
    if (this.credential === null) return "pending";

    for (const chunk of plainAnswer(this.credential))
      this.send(`AUTHENTICATE ${chunk}`);

    this.credential = null;

    return "pending";
  }
}
