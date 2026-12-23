import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { linksPostgres, linksSqlite } from "./stores/chat-links/store";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { lockInitiativeWrites } from "./organisation-lock";
import { endpointErrors, problem } from "./problems";
import { type ChatRelay, Topic } from "./project-chat-relay";
import {
  QuestionText,
  type QuestionStore,
  type QuestionRow,
} from "./stores/chat-questions/contract";
import { questionBinding } from "./stores/chat-questions/policy";
import { questionStorePostgres } from "./stores/chat-questions/postgres";
import { questionStoreSqlite } from "./stores/chat-questions/sqlite";
import { requireInitiativeAdministrator } from "./stores/initiative-members/policy";
import { currentAccess } from "./stores/project-members/chat";
import { Uuid } from "./validation";

const path = "/integrations/project-chat/routes/:id/questions/:questionId";
const payload = Schema.Struct({
  recipientUserId: Schema.optionalKey(Uuid),
  text: QuestionText,
  topic: Schema.optionalKey(Topic),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
const params = { id: Uuid, questionId: Uuid };
const success = Schema.Struct({
  questionId: Uuid,
  recipientUserId: Uuid,
  text: QuestionText,
  topic: Schema.NullOr(Topic),
  expiresAt: Schema.String,
  status: Schema.Literals(["expired", "answered", "delivered", "claimed", "pending"]),
  answer: Schema.NullOr(QuestionText),
});

export const chatQuestionsGroup = HttpApiGroup.make("chatQuestions")
  .add(
    HttpApiEndpoint.put("putProjectChatQuestion", path, {
      params,
      payload,
      success,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("getProjectChatQuestion", path, { params, success, error: endpointErrors }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

function view(row: QuestionRow): typeof success.Type {
  return {
    questionId: row.id,
    recipientUserId: row.recipientId,
    text: row.text,
    topic: row.topic,
    expiresAt: row.expiresAt.toISOString(),
    status: row.answer
      ? "answered"
      : row.expiresAt.getTime() <= Date.now()
        ? "expired"
        : row.messageId
          ? "delivered"
          : row.claimId
            ? "claimed"
            : "pending",
    answer: row.answer,
  };
}

const denied = () => Effect.fail(problem(403, "Project question unavailable."));

/** Only the issuing human administrator can read back the question and its response. */
function manage(
  relay: ChatRelay,
  member: Member,
  routeId: string,
  id: string,
  input?: typeof payload.Type,
) {
  const organisationId = member.organisationId;
  const work = (store: QuestionStore, links: Pick<ReturnType<typeof linksPostgres>, "verify">) =>
    Effect.gen(function* () {
      if (member.service) return yield* denied();
      yield* requireInitiativeAdministrator(store.roster, member);
      const route = relay?.bindings.get(routeId);
      if (!relay || relay.organisationId !== organisationId || !route?.operations)
        return yield* denied();
      const existing = yield* store.find(organisationId, id);
      const projectId = route.projectId.toLowerCase();
      const generation = route.generation.toLowerCase();
      const officerId = route.operations.officerId.toLowerCase();
      if (
        existing &&
        (existing.operatorId !== member.id ||
          existing.projectId !== projectId ||
          existing.routeId !== routeId ||
          existing.generation !== generation ||
          existing.officerId !== officerId)
      )
        return yield* denied();
      if (!existing && !input)
        return yield* Effect.fail(problem(404, "Project question not found."));
      const recipient = input ? input.recipientUserId?.toLowerCase() : existing?.recipientId;
      if (route.conversationKind === "groupChat" && !recipient)
        return yield* Effect.fail(problem(400, "A group question requires one recipient."));
      const matches = Object.entries(route.people).filter(
        ([, userId]) => !recipient || userId.toLowerCase() === recipient,
      );
      const [person] = matches;
      if (!person || matches.length !== 1) return yield* denied();
      const [actorId, user] = person;
      const recipientId = user.toLowerCase();
      const topic = input ? (input.topic ?? null) : (existing?.topic ?? null);
      if (topic && topic !== route.adviceTopic) return yield* denied();
      const target = {
        organisationId,
        projectId,
        userId: recipientId,
        actorId,
        officerId,
        fleetId: route.operations.fleetId.toLowerCase(),
        tenantId: route.tenantId,
        platform: route.operations.platform,
      };
      const bindingId = questionBinding(route, yield* links.verify(target));
      yield* currentAccess(store.roster, {
        target,
        source: relay.source,
        ...(topic ? { action: "advice", topic } : { action: "enquiry" }),
      });
      if (existing) {
        if (
          existing.bindingId !== bindingId ||
          existing.actorId !== actorId ||
          existing.recipientId !== recipientId
        )
          return yield* denied();
        if (input && (existing.topic !== topic || existing.text !== input.text))
          return yield* Effect.fail(problem(409, "The project question already exists."));
        return view(existing);
      }
      if (!input) return yield* denied();
      const row: QuestionRow = {
        id,
        organisationId,
        routeId,
        generation,
        projectId,
        officerId,
        operatorId: member.id,
        recipientId,
        actorId,
        bindingId,
        topic,
        text: input.text,
        expiresAt: new Date(Date.now() + 86_400_000),
        claimId: null,
        deliveryChecked: false,
        messageId: null,
        admissionId: null,
        answer: null,
      };
      yield* store.create(row);
      yield* store.roster.audit(member, {
        action: "projectChat.questionCreated",
        entityType: "ProjectChatQuestion",
        entityId: id,
        projectId,
        summary: "Created a project chat question.",
        changes: { routeId, recipientId },
      });
      return view(row);
    });
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockInitiativeWrites(tx, organisationId),
          work(questionStorePostgres(tx), linksPostgres(tx)),
        ),
      ),
    sqlite: ({ db }) => db.transaction((tx) => work(questionStoreSqlite(tx), linksSqlite(tx))),
  });
}

export const chatQuestionsHandlers =
  (relay: ChatRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof chatQuestionsGroup>) =>
    handlers
      .handle("putProjectChatQuestion", ({ params, payload }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (member) =>
            manage(
              relay,
              member,
              params.id.toLowerCase(),
              params.questionId.toLowerCase(),
              payload,
            ),
          ),
        ),
      )
      .handle("getProjectChatQuestion", ({ params }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (member) =>
            manage(relay, member, params.id.toLowerCase(), params.questionId.toLowerCase()),
          ),
        ),
      );
