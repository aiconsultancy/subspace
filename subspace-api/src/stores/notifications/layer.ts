import { Effect, Layer } from "effect";
import { onBackend } from "../../db/selected";
import { Notifications } from "./contract";
import { postgresNotificationStore } from "./postgres";
import { sqliteNotificationStore } from "./sqlite";

export const notificationsLayer = Layer.effect(
  Notifications,
  onBackend({
    postgres: (db) => Effect.succeed(postgresNotificationStore(db)),
    sqlite: ({ db, publishAfterCommit }) =>
      Effect.succeed(sqliteNotificationStore(db, publishAfterCommit)),
  }),
);
