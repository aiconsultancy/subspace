import { expect, test } from "bun:test";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";

test.skipIf(!testDatabase)(
  "only the captain's fleet can deliver pending decision outcomes",
  async () => {
    const database = await isolatedDatabase("decision_outcomes");
    let api: Awaited<ReturnType<typeof startApi>> | undefined;
    try {
      const { client } = database;
      const tenant = await entraTenant();
      const [{ id: org }] = (
        await client.query(
          "INSERT INTO organisations (provider, external_id) VALUES ('entra', $1) RETURNING id",
          [tenant.tenant],
        )
      ).rows;
      const [{ id: ownFleet }, { id: otherFleet }] = (
        await client.query(
          "INSERT INTO fleets (organisation_id, slug, name) VALUES ($1, 'alpha', 'Alpha'), ($1, 'beta', 'Beta') RETURNING id",
          [org],
        )
      ).rows;
      const ownerSubject = crypto.randomUUID();
      const [{ id: owner }] = (
        await client.query(
          "INSERT INTO users (organisation_id, subject, display_name, role) VALUES ($1, $2, 'Example Owner', 'admin') RETURNING id",
          [org, ownerSubject],
        )
      ).rows;
      const [{ id: project }] = (
        await client.query(
          `INSERT INTO projects (organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
         VALUES ($1, 'NAV', 'Navigation', $2, $2, gen_random_uuid()) RETURNING id`,
          [org, owner],
        )
      ).rows;
      async function officer(name: string, rank: string, fleet: string, slug: string) {
        const subject = crypto.randomUUID();
        const [{ id }] = (
          await client.query(
            `INSERT INTO users (organisation_id, subject, display_name, agent_rank, agent_fleet_id,
             agent_fleet, agent_model, registered_by_id, agent_irc_nick)
           VALUES ($1, $2, $3, $4, $5, $6, 'example-model', $7, $3) RETURNING id`,
            [org, subject, name, rank, fleet, slug, owner],
          )
        ).rows;
        return { id, token: await tenant.sign(subject) };
      }
      const captain = await officer("Pioneer", "captain", ownFleet, "alpha");
      const dispatcher = await officer("Pelican", "rearAdmiral", ownFleet, "alpha");
      const recorder = await officer("Beacon", "rearAdmiral", ownFleet, "alpha");
      const outsider = await officer("Horizon", "rearAdmiral", otherFleet, "beta");
      const [first, second, , deferred] = (
        await client.query(
          `INSERT INTO project_decisions
           (organisation_id, project_id, recorded_by_id, identifier, title, decision, decided_on, made_by_type, status)
         VALUES ($1, $2, $3, 'D-00001-NAV', 'First', 'Set the route', '2026-01-01', 'human', 'proposed'),
                ($1, $2, $3, 'D-00002-NAV', 'Second', 'Set a new route', '2026-01-01', 'human', 'proposed'),
                ($1, $2, $3, 'D-00003-NAV', 'Third', 'Keep the existing route', '2026-01-01', 'human', 'accepted'),
                ($1, $2, $4, 'D-00004-NAV', 'Fourth', 'Record officer advice', '2026-01-01', 'human', 'proposed')
         RETURNING id, identifier`,
          [org, project, captain.id, recorder.id],
        )
      ).rows;

      const relaySecret = "synthetic-credential-for-local-slack-tests";
      api = await startApi(
        database.url,
        {
          ...tenant.env,
          SLACK_DECISION_RELAY: JSON.stringify({
            secret: relaySecret,
            organisationId: org,
            workspace: "TTEST",
            people: { UREVIEWER: owner },
            captains: { UBOT: captain.id },
          }),
        },
        tenant.fetchRemote,
      );
      const ownerToken = await tenant.sign(ownerSubject);
      const path = `/api/v1/fleets/${ownFleet}/decision-outcomes`;
      const page = async (suffix = "") => {
        const response = await api!.call(path + suffix, dispatcher.token);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await page()).toEqual({ items: [], nextCursor: null });

      for (const [decision, status] of [
        [first, "accepted"],
        [second, "rejected"],
        [deferred, "accepted"],
      ]) {
        const response = await api.call(
          `/api/v1/decisions/${decision.identifier}/status`,
          ownerToken,
          "PUT",
          { status, version: 1 },
        );
        expect(response.status).toBe(200);
      }
      await client.query("UPDATE users SET agent_rank = 'captain' WHERE id = $1", [recorder.id]);
      expect(
        (await api.call(`${path}/${deferred.id}/delivered`, dispatcher.token, "POST")).status,
      ).toBe(404);
      const firstPage = await page("?limit=1");
      expect(firstPage.items).toMatchObject([
        { ...second, recordedByUserId: captain.id, status: "rejected" },
      ]);
      expect(firstPage.nextCursor).toBeString();
      expect(
        (await page(`?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`)).items,
      ).toMatchObject([{ ...first, recordedByUserId: captain.id, status: "accepted" }]);

      const receipt = `${path}/${second.id}/delivered`;
      for (const token of [ownerToken, captain.token, outsider.token]) {
        expect((await api.call(path, token)).status).toBe(403);
        expect((await api.call(receipt, token, "POST")).status).toBe(403);
      }
      expect((await api.call(receipt, dispatcher.token, "POST")).status).toBe(204);
      expect((await api.call(receipt, dispatcher.token, "POST")).status).toBe(204);
      expect((await page()).items.map((item: { id: string }) => item.id)).toEqual([first.id]);
      await client.query("UPDATE users SET agent_rank = 'rearAdmiral' WHERE id = $1", [captain.id]);
      expect((await api.call(receipt, dispatcher.token, "POST")).status).toBe(204);

      await client.query("UPDATE users SET agent_rank = 'captain' WHERE id = $1", [captain.id]);
      await client.query("UPDATE projects SET next_decision_number = 5 WHERE id = $1", [project]);

      async function proposeChoice(collectNotes = false) {
        const response = await api!.call("/api/v1/decisions", captain.token, "POST", {
          projectId: project,
          title: "Where should we run the trial?",
          decidedOn: "2026-01-01",
          decision: "Choose the first trial site.",
          chatAnswerWindowMinutes: 15,
          choices: {
            recommendedOptionId: "pilot",
            options: [
              {
                id: "pilot",
                label: "Use the pilot site",
                ...(collectNotes && { notes: "required" }),
              },
              { id: "all", label: "Use all sites" },
            ],
          },
        });
        expect(response.status).toBe(201);
        return response.json();
      }

      const choice = await proposeChoice();
      expect(choice.recorderIrcAccount).toBe("Pioneer");
      const choiceStatus = `/api/v1/decisions/${choice.id}/status`;
      const evidence = { kind: "ircMessage", reference: "example/#pilot/msg42" };
      const answer = {
        status: "accepted",
        version: 1,
        selectedOptionId: "all",
        chatAnswerSource: evidence,
      };
      expect((await api.call(choiceStatus, captain.token, "PUT", answer)).status).toBe(403);
      const noAgent = {
        agentModel: null,
        evidenceKind: null,
        evidenceReference: null,
        evidenceExcerpt: null,
      };
      expect(choice.answerProvenance).toBeNull();
      const mcpAnswer = (token: string, args: Record<string, unknown>) =>
        api!.call(
          "/mcp",
          token,
          "POST",
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "subspace_set_decision_status", arguments: args },
          },
          { Accept: "application/json, text/event-stream" },
        );
      for (const [token, version, status] of [
        [captain.token, 1, 403],
        [ownerToken, 42, 409],
      ] as const) {
        const refusal = await mcpAnswer(token, { decisionId: choice.id, ...answer, version });
        expect(refusal.status).toBe(200);
        expect((await refusal.json()).result).toMatchObject({
          isError: true,
          structuredContent: { status },
        });
      }
      expect(
        await (await api.call(`/api/v1/decisions/${choice.id}`, ownerToken)).json(),
      ).toMatchObject({ status: "proposed", version: 1 });
      expect(
        (await api.call(choiceStatus, ownerToken, "PUT", { ...answer, version: 42 })).status,
      ).toBe(409);
      expect(
        (await api.call(choiceStatus, ownerToken, "PUT", { ...answer, selectedOptionId: "bad" }))
          .status,
      ).toBe(400);
      const resolved = await api.call(choiceStatus, ownerToken, "PUT", answer);
      expect(resolved.status).toBe(200);
      expect(await resolved.json()).toMatchObject({
        status: "accepted",
        selectedOptionId: "all",
        chatAnswerSource: evidence,
        answerProvenance: { channel: "irc", ...noAgent },
        version: 2,
        acceptedByUserId: owner,
        madeByType: "human",
        madeByUserId: owner,
        recordedByUserId: captain.id,
      });
      expect((await api.call(choiceStatus, ownerToken, "PUT", answer)).status).toBe(409);
      expect((await page()).items).toContainEqual(
        expect.objectContaining({
          id: choice.id,
          status: "accepted",
          hasAnswerNotes: false,
        }),
      );

      const expired = await proposeChoice();
      await client.query("UPDATE project_decisions SET chat_expires_at = now() WHERE id = $1", [
        expired.id,
      ]);
      const expiredStatus = `/api/v1/decisions/${expired.id}/status`;
      expect((await api.call(expiredStatus, ownerToken, "PUT", answer)).status).toBe(409);
      expect(
        (
          await api.call(expiredStatus, ownerToken, "PUT", {
            status: "accepted",
            version: 1,
          })
        ).status,
      ).toBe(400);
      const approved = await api.call(expiredStatus, ownerToken, "PUT", {
        status: "accepted",
        version: 1,
        selectedOptionId: "pilot",
      });
      expect(approved.status).toBe(200);
      expect(await approved.json()).toMatchObject({
        status: "accepted",
        selectedOptionId: "pilot",
        chatAnswerSource: null,
        answerProvenance: { channel: "decisions", ...noAgent },
      });

      const asked = await proposeChoice();
      const onBehalf = {
        agentModel: "Claude Opus 5.5",
        evidenceKind: "agentConversation",
        evidenceReference: "Local session, 10 December 2026",
        evidenceExcerpt: "Use all sites.",
      };
      const askedAnswer = {
        decisionId: asked.identifier,
        status: "accepted",
        version: 1,
        selectedOptionId: "all",
      };
      for (const invalid of [
        askedAnswer,
        { ...askedAnswer, onBehalf: { ...onBehalf, channel: "decisions" } },
        { ...askedAnswer, onBehalf: { evidenceExcerpt: "Use all sites." } },
        { ...askedAnswer, answerProvenance: { channel: "decisions" } },
      ]) {
        const refusal = await mcpAnswer(ownerToken, invalid);
        expect((await refusal.json()).result).toMatchObject({
          isError: true,
          structuredContent: { status: 400 },
        });
      }
      const agentAnswer = await mcpAnswer(ownerToken, {
        ...askedAnswer,
        answerNotes: "Asked in my local session.",
        onBehalf,
      });
      const recorded = { channel: "mcpAgent", ...onBehalf };
      const mcpResult = (await agentAnswer.json()).result;
      expect(mcpResult).toMatchObject({
        isError: false,
        structuredContent: {
          identifier: asked.identifier,
          status: "accepted",
          selectedOptionId: "all",
          version: 2,
          answerProvenance: {
            channel: recorded.channel,
            agentModel: recorded.agentModel,
            evidenceKind: recorded.evidenceKind,
          },
        },
      });
      expect(mcpResult.structuredContent.answerProvenance).not.toHaveProperty("evidenceReference");
      expect(mcpResult.structuredContent.answerProvenance).not.toHaveProperty("evidenceExcerpt");
      expect(
        await (await api.call(`/api/v1/decisions/${asked.id}`, ownerToken)).json(),
      ).toMatchObject({
        status: "accepted",
        answerNotes: "Asked in my local session.",
        acceptedByUserId: owner,
        madeByUserId: owner,
        answerProvenance: recorded,
      });
      const revisions = await (
        await api.call(`/api/v1/decisions/${asked.id}/revisions`, ownerToken)
      ).json();
      const latest = await (
        await api.call(
          `/api/v1/decisions/${asked.id}/revisions/${revisions.items[0].id}`,
          ownerToken,
        )
      ).json();
      expect(latest.snapshot).toMatchObject({ answerProvenance: recorded });

      const withNotes = await proposeChoice(true);
      const note = "Keep the pilot and check the fallback.";
      expect(
        (
          await api.call(`/api/v1/decisions/${withNotes.id}/status`, ownerToken, "PUT", {
            status: "accepted",
            version: 1,
            selectedOptionId: "pilot",
            answerNotes: note,
          })
        ).status,
      ).toBe(200);
      const item = (await page()).items.find(
        (outcome: { id: string }) => outcome.id === withNotes.id,
      );
      expect(item).toMatchObject({ selectedOptionId: "pilot", hasAnswerNotes: true });
      expect(item).not.toHaveProperty("answerNotes");

      const dismissed = await proposeChoice();
      const rejected = await api.call(
        `/api/v1/decisions/${dismissed.id}/status`,
        ownerToken,
        "PUT",
        {
          status: "rejected",
          version: 1,
          chatAnswerSource: evidence,
        },
      );
      expect(rejected.status).toBe(200);
      expect(await rejected.json()).toMatchObject({
        status: "rejected",
        selectedOptionId: null,
        chatAnswerSource: evidence,
      });
      const dismissalWithNotes = await proposeChoice();
      expect(
        (
          await api.call(`/api/v1/decisions/${dismissalWithNotes.id}/status`, ownerToken, "PUT", {
            status: "rejected",
            version: 1,
            answerNotes: "Try a smaller pilot.",
          })
        ).status,
      ).toBe(200);
      const rejectedItem = (await page()).items.find(
        (outcome: { id: string }) => outcome.id === dismissalWithNotes.id,
      );
      expect(rejectedItem).toMatchObject({ status: "rejected", hasAnswerNotes: true });
      expect(rejectedItem).not.toHaveProperty("answerNotes");

      const slack = await proposeChoice();
      const slackRoute = `/api/v1/integrations/slack/decision-questions/${slack.identifier}`;
      const relayHeaders = { "x-subspace-slack-relay": relaySecret };
      const actor = { team: "TTEST", bot: "UBOT", user: "UREVIEWER" };
      const query = new URLSearchParams(actor);
      expect((await api.call(`${slackRoute}?${query}`)).status).toBe(401);
      expect(
        (
          await api.call(
            `${slackRoute}?${new URLSearchParams({ ...actor, team: "TOTHER" })}`,
            undefined,
            "GET",
            undefined,
            relayHeaders,
          )
        ).status,
      ).toBe(403);
      const preview = await api.call(
        `${slackRoute}?${query}`,
        undefined,
        "GET",
        undefined,
        relayHeaders,
      );
      expect(preview.status).toBe(200);
      expect(await preview.json()).toMatchObject({
        identifier: slack.identifier,
        choices: slack.choices,
      });
      const direct = await api.call(`/api/v1/decisions/${slack.id}/status`, ownerToken, "PUT", {
        ...answer,
        chatAnswerSource: { ...evidence, kind: "slackMessage" },
      });
      expect(direct.status).toBe(403);
      const answered = await api.call(
        slackRoute,
        undefined,
        "POST",
        {
          ...actor,
          channel: "CTEST",
          message: "123.456789",
          status: "accepted",
          selectedOptionId: "all",
          version: 1,
        },
        relayHeaders,
      );
      expect(answered.status).toBe(200);
      expect(await answered.json()).toMatchObject({ status: "accepted", selectedOptionId: "all" });
      const receiptInDecisions = await api.call(`/api/v1/decisions/${slack.id}`, ownerToken);
      expect(await receiptInDecisions.json()).toMatchObject({
        acceptedByUserId: owner,
        chatAnswerSource: {
          kind: "slackMessage",
          reference: "https://app.slack.com/archives/CTEST/p123456789",
        },
        answerProvenance: { channel: "slack", ...noAgent },
      });
    } finally {
      await api?.close();
      await database.drop();
    }
  },
);
