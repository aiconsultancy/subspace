import { randomUUID } from "node:crypto";
import { Context, Effect, Schema } from "effect";
import { imageTypes, maxIssueBytes } from "./file-validation";
import type { Member } from "./identity";
import { mediaDescriptor } from "./issue-media";
import { canonicalBase64, digest, storeReservedFile, withStores } from "./media";
import { attachmentFields } from "./media-contract";
import { problem } from "./problems";
import {
  liveRoutes,
  chatDenied,
  type ChatRelay,
  Envelope,
  teamsAttachmentEvent,
} from "./project-chat-relay";
import { snapshot, transaction, type Store } from "./stores/chat-operations/store";
import type { UploadRow } from "./stores/media-reads/contract";
import type { ReservedFile } from "./stores/media-writes/contract";
import { insertReserved, issueMediaAudit, requireUploadIssue } from "./stores/media-writes/policy";
import { currentAccess } from "./stores/project-members/chat";
import { Ref, Uuid } from "./validation";

export const TeamsAttachmentRelay = Context.Reference<ChatRelay>("subspace/TeamsAttachmentRelay", {
  defaultValue: () => null,
});
const { fileName, contentType, base64 } = attachmentFields("subspace_import_teams_attachment");
export const TeamsAttachment = Schema.Struct({
  issue: Ref,
  fileName,
  contentType,
  base64,
  routeId: Uuid,
  ...Envelope.fields,
});
const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const decodeIntent = Schema.decodeUnknownEffect(
  Schema.Struct({ issue: Ref, fileName, contentType, sha256 }),
  { onExcessProperty: "error" },
);
const hash = (value: unknown) => digest(Buffer.from(JSON.stringify(value)));
const deny = () => Effect.fail(chatDenied());
const conflict = () =>
  Effect.fail(problem(409, "This Teams attachment has already been processed."));

const verifyImport = Effect.fnUntraced(function* (
  member: Member,
  input: typeof TeamsAttachment.Type,
) {
  const relay = yield* TeamsAttachmentRelay;
  const key = member.keyCredential;
  if (
    !relay ||
    member.source !== "mcp" ||
    !member.active ||
    member.service ||
    member.relayedCrew ||
    member.agentRank !== "rearAdmiral" ||
    member.agentShipId ||
    !key?.scopes.includes("api")
  )
    return yield* deny();
  const { claim, route, target, source } = yield* Effect.flatMap(
    teamsAttachmentEvent(relay, input.routeId, input),
    snapshot,
  );
  const ops = route.operations;
  if (
    claim.action !== "importTeamsAttachment" ||
    claim.admissionId ||
    ops?.platform !== "teams" ||
    target.organisationId !== member.organisationId ||
    ops.officerId !== member.id ||
    ops.fleetId !== member.agentFleetId
  )
    return yield* deny();
  const intent = yield* decodeIntent(claim.input).pipe(Effect.mapError(chatDenied));
  if (
    input.issue !== intent.issue ||
    input.fileName !== intent.fileName ||
    input.contentType !== intent.contentType
  )
    return yield* deny();
  return { relay, key, claim, route, target, source, ops, intent };
});

export const importTeamsAttachment = Effect.fnUntraced(function* (
  member: Member,
  input: typeof TeamsAttachment.Type,
) {
  const { relay, key, claim, route, target, source, ops, intent } = yield* verifyImport(
    member,
    input,
  );
  const bytes = yield* canonicalBase64(input.base64);
  if (bytes.length > maxIssueBytes)
    return yield* Effect.fail(problem(400, "This file is too large."));
  const kind = imageTypes.some((type) => type === input.contentType) ? "image" : "file";
  const { organisationId, projectId, userId } = target;
  const link = { ...target, ...ops, tenantId: route.tenantId, actorId: claim.actorId };
  const eventKey = hash(["teams-attachment", route.id, claim.requestId]);

  // Both phases run under the organisation write lock. Invalidate in-flight work on a relink.
  let reservedBinding: string | undefined;
  const check = (store: Store) =>
    Effect.gen(function* () {
      if ((yield* liveRoutes(store.rows, relay)).get(route.id)?.generation !== route.generation)
        return yield* deny();
      const binding = yield* store.links.verify(link, key.id);
      if (reservedBinding !== undefined && reservedBinding !== binding) return yield* deny();
      yield* currentAccess(store.questions.roster, { target, source, action: "order" });
      const issue = yield* requireUploadIssue(store.media, member, intent.issue);
      if (issue.projectId !== projectId) return yield* deny();
      const requestDigest = hash([
        route.generation,
        binding,
        claim.sourceAt,
        projectId,
        userId,
        issue.id,
        intent.issue,
        intent.fileName,
        intent.contentType,
        intent.sha256,
      ]);
      const prior = yield* store.find(eventKey);
      return { binding, issueId: issue.id, requestDigest, prior };
    });
  const reserve = (file: ReservedFile) =>
    transaction(organisationId, (store) =>
      Effect.gen(function* () {
        if (file.sha256 !== intent.sha256) return yield* deny();
        const { binding, issueId, requestDigest, prior } = yield* check(store);
        if (prior) {
          if (prior.requestDigest !== requestDigest || !prior.receipt) return yield* conflict();
          const published = yield* store.media.lockUpload({
            organisationId,
            id: prior.receipt,
            kind,
            issueId,
          });
          if (
            published?.state !== "ready" ||
            published.uploadedById !== member.id ||
            published.sha256 !== file.sha256
          )
            return yield* conflict();
          return { kind: "replay", published } as const;
        }
        reservedBinding = binding;
        return yield* insertReserved(
          store.media,
          member,
          { issueId, projectId: null },
          kind,
          file,
          false,
        );
      }),
    );
  const publish = (row: UploadRow) =>
    transaction(organisationId, (store) =>
      Effect.gen(function* () {
        const { issueId, requestDigest, prior } = yield* check(store);
        if (issueId !== row.issueId) return yield* deny();
        if (prior) return yield* conflict();
        const ready = yield* store.media.markReady(row);
        if (!ready) return;
        const audit = issueMediaAudit("issue.attachmentAdded", ready, projectId);
        yield* store.media.audit(member, {
          ...audit,
          changes: {
            ...audit.changes,
            source: "teams",
            sourceUserId: userId,
            sourceRequestHash: eventKey,
          },
        });
        const now = new Date();
        yield* store.purge(now);
        yield* store.insert({
          organisationId,
          id: randomUUID(),
          eventKey,
          requestDigest,
          receipt: ready.id,
          expiresAt: new Date(now.getTime() + 86_400_000),
        });
        return ready;
      }),
    );
  const row = yield* withStores(({ writes }) =>
    storeReservedFile(
      { reserve, publish, cleanup: writes.cleanup },
      { name: intent.fileName, contentType: intent.contentType },
      bytes,
      { finishOnDisconnect: true },
    ),
  );
  return mediaDescriptor(row);
});
