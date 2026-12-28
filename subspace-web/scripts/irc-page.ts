/**
 * Makes Node act as a page on `http://localhost` for `pnpm check:irc`. The
 * IRC image lets in only pages of the origins it knows, and Node names none.
 */
export class PageWebSocket extends WebSocket {
  public constructor(address: string | URL, protocols: string) {
    super(address, { protocols, headers: { Origin: "http://localhost" } });
  }
}

const page = new EventTarget();

Object.assign(globalThis, {
  WebSocket: PageWebSocket,
  addEventListener: page.addEventListener.bind(page),
  removeEventListener: page.removeEventListener.bind(page),
});
