import { expect, test } from "bun:test";
import { sign, randomUUID } from "node:crypto";
import { chatLinksFixture } from "./chat-links-fixture";
import { testDatabase } from "./entra-stack";

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `${engine} restricts signed question and answer delivery to the addressed Viewer with current access`,
    async () => {
      const {
        call,
        close,
        enrol,
        execute,
        routes,
        teams,
        admin,
        member,
        userId,
        projectId,
        secret,
        privateKey,
      } = await chatLinksFixture(engine);
      try {
        await enrol();
        const binding = "/project-chat/teams/bindings/" + userId;
        await call(200, admin, binding, "PUT", { enabled: true });
        const { id: routeId, generation: previousGeneration, adviceTopic, ...base } = routes[1];
        const url = "/project-chat/routes/" + routeId;
        const config = { ...base, adviceTopics: ["launch", "support"] };
        for (const invalid of [
          { ...config, adviceTopic },
          { ...base, adviceTopics: ["launch", "launch"] },
        ])
          await call(400, admin, url, "PUT", { previousGeneration, route: invalid });
        const { generation, appId, tenantId, conversationId, conversationKind } = await call(
          200,
          admin,
          url,
          "PUT",
          { previousGeneration, route: config },
        );
        const route = "/integrations/project-chat/routes/" + routeId;
        const context = {
          audience: "subspace:project-chat:v1",
          routeId,
          generation,
          appId,
          tenantId,
          conversationId,
          conversationKind,
          actorId: teams.actorId,
        };
        function event(status = 200) {
          const requestId = randomUUID();
          const sourceAt = Date.now();
          return (
            purpose: string,
            input: object,
            action = purpose,
            admissionId?: string,
            expected = status,
          ) => {
            const bytes = Buffer.from(
              JSON.stringify({
                ...context,
                requestId,
                sourceAt,
                purpose,
                observedAt: Math.floor(Date.now() / 1000),
                action,
                input,
                admissionId,
              }),
            );
            const signature = sign("sha256", bytes, {
              key: privateKey,
              dsaEncoding: "ieee-p1363",
            }).toString("base64");
            return call(expected, secret, route + "/operations/" + purpose, "POST", {
              payload: bytes.toString("base64"),
              signature,
            });
          };
        }
        const topics = `/projects/${projectId}/chat-topics/${userId}`;
        const { version } = await call(200, admin, topics, "GET");
        const grants = await call(200, admin, topics, "PUT", {
          version,
          topics: ["launch", "support", "unrouted"],
        });
        await call(403, admin, route + "/questions/" + randomUUID(), "PUT", {
          text: "Check?",
          recipientUserId: userId,
          topic: "unrouted",
        });
        await execute("update organisations set initiative_access_mode='scoped'");
        await execute("update initiative_memberships set role='viewer' where user_id=$1", userId);
        await event(403)("admit", { title: "Launch", summary: "Check status." }, "issue-request");
        for (const topic of [undefined, "launch", "support"]) {
          const action = topic ? "advice" : "reply";
          const questionId = randomUUID();
          const path = route + "/questions/" + questionId;
          const payload = {
            text: "Ready to launch?",
            recipientUserId: userId,
            ...(topic && { topic }),
          };
          await call(403, member, path, "PUT", payload);
          const pending = await call(200, admin, path, "PUT", payload);
          expect(pending).toMatchObject({ status: "pending", answer: null, questionId });
          expect(await call(200, admin, path, "PUT", payload)).toEqual(pending);
          await call(409, admin, path, "PUT", { ...payload, text: "Changed" });
          const ask = event();
          const messageId = randomUUID();
          expect(await ask("prepare-question", { questionId })).toEqual({
            outcome: "question-prepared",
            issuedId: questionId,
          });
          expect(await ask("claim-question", { questionId })).toEqual({
            outcome: "question-claimed",
            issuedId: questionId,
            answerAction: action,
            text: payload.text,
          });
          await ask("question-delivery", { questionId });
          await ask("record-question", { questionId, messageId });
          const answer = event();
          const input = { questionId, messageId, text: "Yes." };
          await event(403)("admit", { ...input, messageId: randomUUID() }, action);
          if (action === "advice") await event(403)("admit", input, "reply");
          const { admissionId } = await answer("admit", input, action);
          expect(admissionId).toBeString();
          if (topic === "launch") {
            await call(200, admin, topics, "PUT", { version: grants.version, topics: ["support"] });
            await event(403)("admit", input, action);
            await answer("apply", input, action, admissionId, 403);
            continue;
          }
          await answer("apply", input, action, admissionId);
          expect(await answer("deliver", input, action, admissionId)).toMatchObject({
            outcome: "answer-recorded",
          });
          await call(403, member, path, "GET");
          expect(await call(200, admin, path, "GET")).toMatchObject({
            status: "answered",
            answer: input.text,
          });
          await call(200, admin, binding, "PUT", { enabled: false });
          await call(200, admin, binding, "PUT", { enabled: true });
          await call(403, admin, path, "GET");
          await event(403)("prepare-question", { questionId });
        }
        const questionId = randomUUID();
        await call(200, admin, route + "/questions/" + questionId, "PUT", {
          recipientUserId: userId,
          text: "Confirm?",
        });
        const ask = event();
        const messageId = randomUUID();
        await ask("prepare-question", { questionId });
        await ask("claim-question", { questionId });
        await ask("question-delivery", { questionId });
        await ask("record-question", { questionId, messageId });
        const input = { questionId, messageId, text: "Confirmed." };
        const answer = event();
        const { admissionId } = await answer("admit", input, "reply");
        const pendingId = randomUUID();
        await call(200, admin, route + "/questions/" + pendingId, "PUT", {
          recipientUserId: userId,
          text: "Still there?",
        });
        await execute("delete from initiative_memberships where user_id=$1", userId);
        await answer("apply", input, "reply", admissionId, 403);
        await event(403)("admit", input, "reply");
        await event(403)("claim-question", { questionId: pendingId });
      } finally {
        await close();
      }
    },
    30_000,
  );
}
