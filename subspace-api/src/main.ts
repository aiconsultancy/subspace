import { BunRuntime } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { server } from "./api";
import { readDevKey } from "./auth";
import { config } from "./config";

BunRuntime.runMain(
  Effect.gen(function* () {
    const options = yield* Effect.try(config);
    const { dev } = options;
    const key = dev ? yield* Effect.tryPromise(() => readDevKey(dev.keyPath)) : null;
    yield* Layer.launch(server(options, key));
  }),
);
