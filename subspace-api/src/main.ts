import { BunRuntime } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { server } from "./api";
import { readDevKey } from "./auth";
import { config } from "./config";
import { mcpAccess } from "./mcp-access";

BunRuntime.runMain(
  Effect.gen(function* () {
    const options = yield* Effect.try(config);
    const hosted = yield* Effect.try(() => mcpAccess(process.env, options));
    const { dev } = options;
    const key = dev ? yield* Effect.tryPromise(() => readDevKey(dev.keyPath)) : null;
    yield* Layer.launch(server(options, key, { mcpAccess: hosted }));
  }),
);
