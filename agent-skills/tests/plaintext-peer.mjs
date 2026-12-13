// Only the test CLI imports this. Keep the connection on loopback and
// simulate a remote peer on the IRC socket alone, even on isolated runners.
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const port = Number(new URL(import.meta.url).searchParams.get("port"));
const connect = net.connect;
net.connect = function (options, ...args) {
  const socket = connect(options, ...args);
  if (options.port === port && options.host === "127.0.0.1") {
    Object.defineProperty(socket, "remoteAddress", { value: "192.0.2.1" });
  }
  return socket;
};
syncBuiltinESMExports();
