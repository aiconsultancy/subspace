import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type CollaborationFixture, collaborationFixture } from "./decision-collaboration-fixture";
import { testDatabase } from "./entra-stack";

type Decision = {
  id: string;
  identifier: string;
  version: number;
  canChangeAnswer: boolean;
  status: string;
  decidedOn: string;
  answeredAt: string | null;
  acceptedAt: string | null;
  rejectedAt: string | null;
};
type Comment = { id: string; body: string; version: number; replyCount: number };
type Notice = {
  decisionId: string;
  issueId: string | null;
  commentId: string | null;
  type: string;
};
type Page<T> = { items: T[]; nextCursor: string | null };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `${engine} decision collaboration over HTTP`,
    () => {
      let fixture: CollaborationFixture;
      beforeEach(async () => {
        fixture = await collaborationFixture(engine);
      }, 15_000);
      afterEach(() => fixture?.close());

      function create(fields = {}, who = fixture.admin) {
        return fixture.json<Decision>(201, who, "/decisions", "POST", {
          projectId: fixture.projectId,
          title: "Choose an approach",
          decision: "Choose how to proceed.",
          decidedOn: "2026-01-01",
          ...fields,
        });
      }
      const path = (decision: Decision) => `/decisions/${decision.id}`;
      const accepted = (decision: Decision, fields = {}, who = fixture.assignee) =>
        fixture.json<Decision>(200, who, `${path(decision)}/status`, "PUT", {
          status: "accepted",
          version: decision.version,
          ...fields,
        });
      const change = (decision: Decision, body: object, who = fixture.lead, code = 200) =>
        fixture.json<Decision>(code, who, `${path(decision)}/answer`, "PUT", {
          version: decision.version,
          ...body,
        });
      const notices = async (who: typeof fixture.admin, decision: Decision) =>
        (await fixture.json<Page<Notice>>(200, who, "/notifications")).items.filter(
          (item) => item.decisionId === decision.id,
        );

      test("limits answer changes, preserves private history and restores a superseded decision", async () => {
        const { admin, lead, assignee, reader, recorder, dispatcher, json, mcp } = fixture;
        const predecessor = await create({ status: "accepted" });
        const issue = await json<{ id: string }>(201, admin, "/issues", "POST", {
          title: "Example issue",
          summary: "Example work",
          projectId: fixture.projectId,
          ownerId: assignee.id,
        });
        const decision = await create(
          {
            supersedesId: predecessor.id,
            issueIds: [issue.id],
            choices: {
              recommendedOptionId: "first",
              options: [
                { id: "first", label: "First" },
                { id: "second", label: "Second" },
              ],
            },
          },
          recorder,
        );
        expect(decision.canChangeAnswer).toBe(false);
        await change(decision, { status: "proposed", reason: "Reconsider" }, lead, 409);
        const initial = await accepted(decision, {
          selectedOptionId: "first",
          answerNotes: "Initial note",
        });
        expect(initial.canChangeAnswer).toBe(true);
        expect(await json(200, lead, path(predecessor))).toMatchObject({ status: "superseded" });
        for (const who of [admin, lead, assignee, reader, recorder, dispatcher]) {
          const allowed = [admin, lead, assignee].includes(who);
          expect((await json<Decision>(200, who, path(initial))).canChangeAnswer).toBe(allowed);
          const { items } = await json<Page<Decision>>(200, who, "/decisions?project=ACME");
          expect(items.find(({ id }) => id === initial.id)?.canChangeAnswer).toBe(allowed);
        }
        for (const who of [reader, recorder, dispatcher])
          await change(initial, { status: "rejected", reason: "Reconsider" }, who, 403);
        for (const reason of [undefined, "  ", "x".repeat(1001)])
          await change(
            initial,
            { status: "accepted", selectedOptionId: "second", reason },
            lead,
            400,
          );

        const changed = await change(initial, {
          status: "accepted",
          selectedOptionId: "second",
          answerNotes: "Updated note",
          reason: "  Use the second option.  ",
        });
        expect(changed).toMatchObject({
          status: "accepted",
          selectedOptionId: "second",
          version: initial.version + 1,
          acceptedByUserId: lead.id,
          rejectedByUserId: null,
          rejectedAt: null,
          answerProvenance: { channel: "decisions" },
          answerChanges: [
            {
              from: {
                status: "accepted",
                selectedOptionId: "first",
                optionLabel: "First",
                answerNotes: "Initial note",
              },
              to: {
                status: "accepted",
                selectedOptionId: "second",
                optionLabel: "Second",
                answerNotes: "Updated note",
              },
              reason: "Use the second option.",
              changedBy: { userId: lead.id },
              changedAt: expect.any(String),
            },
          ],
        });
        expect(await json(200, lead, path(predecessor))).toMatchObject({ status: "superseded" });
        expect(
          await change(initial, { status: "rejected", reason: "Reconsider" }, lead, 409),
        ).toMatchObject({ currentVersion: changed.version });
        expect(await json(200, dispatcher, path(changed))).toMatchObject({
          answerNotes: null,
          answerChanges: [{ from: { answerNotes: null }, to: { answerNotes: null } }],
        });
        expect(await json(200, recorder, path(changed))).toMatchObject({
          answerNotes: "Updated note",
          answerChanges: [{ from: { answerNotes: "Initial note" } }],
        });
        const mcpDetail = await mcp(admin, "subspace_get_decision", {
          decisionId: decision.identifier,
        });
        expect(mcpDetail.answerChanges[0].from).not.toHaveProperty("answerNotes");
        expect(await json(200, admin, `${path(changed)}/revisions`)).toMatchObject({
          items: [{ changedFields: ["answerChange", "selectedOptionId", "answerNotes"] }, {}, {}],
        });

        const rejected = await change(changed, { status: "rejected", reason: "Reconsider" }, admin);
        expect(rejected).toMatchObject({
          acceptedByUserId: null,
          rejectedByUserId: admin.id,
          selectedOptionId: null,
        });
        const revisions = await json<Page<{ changedFields: string[] }>>(
          200,
          admin,
          `${path(rejected)}/revisions`,
        );
        expect(revisions.items[0]?.changedFields).toEqual([
          "answerChange",
          "status",
          "selectedOptionId",
          "answerNotes",
        ]);
        expect(await json(200, lead, path(predecessor))).toMatchObject({
          status: "accepted",
          supersededById: null,
        });
        const acceptedAgain = await change(
          rejected,
          {
            status: "accepted",
            reason: "Proceed",
            selectedOptionId: "first",
          },
          assignee,
        );
        expect(await json(200, lead, path(predecessor))).toMatchObject({ status: "superseded" });
        const reopened = await change(acceptedAgain, { status: "proposed", reason: "Ask again" });
        expect(reopened).toMatchObject({
          status: "proposed",
          canChangeAnswer: false,
          acceptedAt: null,
          acceptedByUserId: null,
          rejectedAt: null,
          rejectedByUserId: null,
          answerNotes: null,
          selectedOptionId: null,
          answerProvenance: null,
          answerChanges: [
            { to: { status: "proposed" } },
            { to: { status: "accepted" } },
            { to: { status: "rejected" } },
            { to: { status: "accepted" } },
          ],
        });
        expect(await json(200, lead, path(predecessor))).toMatchObject({ status: "accepted" });
        expect(
          await json(200, admin, `/audit?entityType=Decision&entityId=${decision.id}`),
        ).toMatchObject({
          items: expect.arrayContaining([
            expect.objectContaining({ action: "decision.answer-changed" }),
          ]),
        });
      });

      test("dates an answer apart from the date given when the decision was logged", async () => {
        const { admin, lead, json, mcp, run } = fixture;
        /** The decision's dates, which its detail, list item and search hit must agree on. */
        const dates = async (decision: Decision) => {
          const [detail, list, found] = await Promise.all([
            json<Decision>(200, admin, path(decision)),
            json<Page<Decision>>(200, admin, "/decisions?project=ACME"),
            json<{ decisions: Page<Decision> }>(200, admin, `/search?q=${decision.identifier}`),
          ]);
          const [expected, ...others] = [
            detail,
            list.items.find(({ id }) => id === decision.id),
            found.decisions.items[0],
          ].map((read) => ({ decidedOn: read?.decidedOn, answeredAt: read?.answeredAt }));
          for (const other of others) expect(other).toEqual(expected!);
          return expected!;
        };
        const given = "2026-01-01";

        const proposal = await create();
        expect(await dates(proposal)).toEqual({ decidedOn: given, answeredAt: null });
        const decision = "Record the date separately.";
        const edited = await mcp(admin, "subspace_update_decision", {
          decisionId: proposal.identifier,
          changes: { version: proposal.version, decision },
        });
        expect(edited).not.toHaveProperty("decision");
        expect(await json(200, admin, path(proposal))).toMatchObject({ decision });
        const answer = await accepted(edited);
        expect(answer.acceptedAt).toEqual(expect.any(String));
        expect(await dates(answer)).toEqual({ decidedOn: given, answeredAt: answer.acceptedAt });
        // An answer saved before provenances were still answered a proposal.
        await run("update project_decisions set answer_provenance = null where id = $1", [
          answer.id,
        ]);
        expect(await dates(answer)).toEqual({ decidedOn: given, answeredAt: answer.acceptedAt });

        const rejected = await change(answer, { status: "rejected", reason: "Reconsider" });
        expect(await dates(rejected)).toEqual({
          decidedOn: given,
          answeredAt: rejected.rejectedAt,
        });
        const reopened = await change(rejected, { status: "proposed", reason: "Ask again" });
        expect(await dates(reopened)).toEqual({ decidedOn: given, answeredAt: null });
        const reason = "We have enough information.";
        const withdrawn = await mcp(admin, "subspace_withdraw_decision", {
          decisionId: reopened.identifier,
          version: reopened.version,
          reason,
        });
        expect(withdrawn).not.toHaveProperty("withdrawalReason");
        expect(withdrawn).toMatchObject({ status: "withdrawn" });
        expect(await json(200, admin, path(reopened))).toMatchObject({ withdrawalReason: reason });

        for (const status of ["accepted", "rejected"]) {
          const logged = await create({ status });
          expect(logged[status === "accepted" ? "acceptedAt" : "rejectedAt"]).not.toBeNull();
          expect(await dates(logged)).toEqual({ decidedOn: given, answeredAt: null });
        }

        const predecessor = await create({ status: "accepted" });
        const changed = await change(
          predecessor,
          { status: "accepted", reason: "Confirmed" },
          lead,
        );
        expect(await dates(changed)).toEqual({ decidedOn: given, answeredAt: changed.acceptedAt });
        await create({ status: "accepted", supersedesId: predecessor.id });
        expect(await dates(changed)).toEqual({ decidedOn: given, answeredAt: changed.acceptedAt });
      });

      test("requeues outcomes with the new version and notifies the other decision participants", async () => {
        const {
          admin,
          reader,
          recorder,
          maker,
          assignee,
          lead,
          dispatcher,
          fleet,
          projectId,
          json,
        } = fixture;
        const issue = await json<{ id: string }>(201, admin, "/issues", "POST", {
          title: "Example issue",
          summary: "Example work",
          projectId,
          ownerId: assignee.id,
        });
        const proposal = await create(
          {
            issueIds: [issue.id],
            madeByType: "human",
            madeByUserId: maker.id,
            evidenceKind: "ircMessage",
            evidenceReference: "example.com",
          },
          recorder,
        );
        const initial = await accepted(proposal, { answerNotes: "Initial note" });
        const feed = `/fleets/${fleet}/decision-outcomes`;
        const delivered = `${feed}/${initial.id}/delivered`;
        const queued = async () =>
          (await json<Page<Decision>>(200, dispatcher, feed)).items.filter(
            ({ id }) => id === initial.id,
          );
        expect(await queued()).toMatchObject([{ version: initial.version, status: "accepted" }]);
        await json(204, dispatcher, delivered, "POST");
        expect(await queued()).toEqual([]);
        const updated = await change(initial, { status: "rejected", reason: "Reconsider" });
        expect(await queued()).toMatchObject([{ version: updated.version, status: "rejected" }]);
        expect(
          await json(409, dispatcher, `${delivered}?version=${initial.version}`, "POST"),
        ).toMatchObject({ currentVersion: updated.version });
        expect(await queued()).toHaveLength(1);
        await json(204, dispatcher, `${delivered}?version=${updated.version}`, "POST");
        expect(await queued()).toEqual([]);
        for (const who of [recorder, assignee, maker])
          expect(await notices(who, updated)).toMatchObject([
            {
              decisionId: updated.id,
              issueId: issue.id,
              commentId: null,
              type: "decisionAnswerChanged",
            },
          ]);
        expect(await notices(lead, updated)).toEqual([]);
        expect(await notices(reader, updated)).toEqual([]);

        const reopened = await change(updated, { status: "proposed", reason: "Ask again" });
        await json(204, dispatcher, `${delivered}?version=${updated.version}`, "POST");
        const acceptedAgain = await accepted(reopened);
        expect(await queued()).toMatchObject([{ version: acceptedAgain.version }]);
        await change(acceptedAgain, { status: "proposed", reason: "Ask again" });
        expect(await queued()).toEqual([]);
        await json(404, dispatcher, delivered, "POST");
      });

      test("refreshes a pending outcome while its recorder is inactive", async () => {
        const { admin, recorder, dispatcher, fleet, json, run } = fixture;
        const proposal = await create({}, recorder);
        const initial = await accepted(proposal, {}, admin);
        const feed = `/fleets/${fleet}/decision-outcomes`;
        const queued = async () =>
          (await json<Page<Decision>>(200, dispatcher, feed)).items.filter(
            ({ id }) => id === initial.id,
          );
        expect(await queued()).toMatchObject([{ version: initial.version, status: "accepted" }]);

        await run("update users set active = false where id = $1", [recorder.id]);
        try {
          const updated = await change(
            initial,
            { status: "rejected", reason: "Reconsider" },
            admin,
          );
          expect(await queued()).toEqual([]);
          await run("update users set active = true where id = $1", [recorder.id]);
          expect(await queued()).toMatchObject([{ version: updated.version, status: "rejected" }]);
          await json(
            409,
            dispatcher,
            `${feed}/${initial.id}/delivered?version=${initial.version}`,
            "POST",
          );
        } finally {
          await run("update users set active = true where id = $1", [recorder.id]);
        }
      });

      test("classifies discussion on create and edit without hiding requests for a person", async () => {
        const { recorder, dispatcher, reader, json, mcp } = fixture;
        const decision = await create();
        const discussion = `${path(decision)}/comments`;
        const body = "Two checks passed.";
        const routine = (await mcp(recorder, "subspace_create_decision_comment", {
          decisionId: decision.identifier,
          body,
        })) as Comment;
        expect(routine).toMatchObject({ kind: "update", needsAttention: false });
        expect(routine).not.toHaveProperty("body");
        const item = `${discussion}/${routine.id}`;
        expect(await json(200, reader, item)).toMatchObject({ body });
        const edit = (version: number, fields: object, code = 200) =>
          json<Comment>(code, recorder, item, "PUT", { version, body, ...fields });
        expect(await edit(1, { needsAttention: true })).toMatchObject({
          kind: "comment",
          needsAttention: true,
          version: 2,
        });
        expect(await edit(2, {})).toMatchObject({ version: 2, needsAttention: true });
        await edit(1, { needsAttention: false }, 409);
        await edit(2, { needsAttention: "yes" }, 400);
        expect(await edit(2, { body: "Please review." })).toMatchObject({
          version: 3,
          kind: "comment",
          needsAttention: true,
        });
        expect(
          await edit(3, {
            needsAttention: false,
            body: `@[Alex](member:${reader.id}) please review.`,
          }),
        ).toMatchObject({
          kind: "comment",
          needsAttention: false,
          version: 4,
        });
        expect(
          await edit(4, { body: `@[Recorder](member:${dispatcher.id}) completed.` }),
        ).toMatchObject({
          kind: "update",
          needsAttention: false,
          version: 5,
        });
        expect(await json(200, reader, item)).toMatchObject({ kind: "update", version: 5 });
        const person = await json<Comment>(201, reader, discussion, "POST", { body });
        expect(person).toMatchObject({ kind: "comment", needsAttention: false });
        const reply = await json<Comment>(201, recorder, discussion, "POST", {
          body,
          parentCommentId: person.id,
        });
        expect(reply).toMatchObject({ kind: "comment" });
        expect(
          await json(200, recorder, `${discussion}/${reply.id}`, "PUT", {
            body: "Updated.",
            version: 1,
          }),
        ).toMatchObject({ kind: "comment", version: 2 });
        expect(
          await json(201, dispatcher, discussion, "POST", { body, parentCommentId: routine.id }),
        ).toMatchObject({ kind: "update" });
        expect(
          await mcp(recorder, "subspace_create_decision_comment", {
            decisionId: decision.id,
            body,
            needsAttention: true,
          }),
        ).toMatchObject({ kind: "comment", needsAttention: true });
        expect(
          await mcp(reader, "subspace_list_decision_comments", { decisionId: decision.id }),
        ).toMatchObject({
          items: [
            { kind: "update", replyCount: 1 },
            { kind: "comment", replyCount: 1 },
            { kind: "comment", needsAttention: true },
          ],
        });
      });

      test("threads comments, preserves versions and sends only new mentions on edit", async () => {
        const { admin, assignee, maker, reader, recorder, dispatcher, json, mcp } = fixture;
        const proposed = await create({
          assigneeId: assignee.id,
          madeByType: "human",
          madeByUserId: maker.id,
          evidenceKind: "ircMessage",
          evidenceReference: "example.com",
        });
        const discussion = `${path(proposed)}/comments`;
        const body = `Hello @[Sam](member:${maker.id}) and @[Alex](member:${reader.id}).`;
        const root = (await mcp(reader, "subspace_create_decision_comment", {
          decisionId: proposed.identifier,
          body,
        })) as Comment;
        expect(root).toMatchObject({ version: 1 });
        const item = `${discussion}/${root.id}`;
        expect(await json(200, reader, item)).toMatchObject({ ...root, body, replyCount: 0 });
        expect(await notices(maker, proposed)).toMatchObject([
          { type: "mentioned", decisionId: proposed.id, commentId: root.id, issueId: null },
        ]);
        for (const who of [admin, assignee])
          expect(await notices(who, proposed)).toMatchObject([
            { type: "decisionCommentAdded", commentId: root.id },
          ]);
        expect(await notices(reader, proposed)).toEqual([]);

        await json(403, admin, item, "PUT", { body: "Forbidden", version: 1 });
        await json(403, assignee, `${item}/delete`, "POST", { version: 1 });
        expect(
          await json(200, reader, item, "PUT", { body: ` ${body} `, version: 1 }),
        ).toMatchObject({ version: 1 });
        const updated = await json<Comment>(200, reader, item, "PUT", {
          body: `${body} Hello @[Sam](member:${dispatcher.id}).`,
          version: 1,
        });
        expect(updated).toMatchObject({ version: 2, editedAt: expect.any(String) });
        expect(await notices(maker, proposed)).toHaveLength(1);
        expect(await notices(admin, proposed)).toHaveLength(1);
        expect(await notices(dispatcher, proposed)).toMatchObject([
          { type: "mentioned", commentId: root.id },
        ]);
        expect(await json(409, reader, item, "PUT", { body: "Stale", version: 1 })).toMatchObject({
          currentVersion: 2,
        });
        expect(await json(409, admin, `${item}/delete`, "POST", { version: 1 })).toMatchObject({
          currentVersion: 2,
        });

        const reply = await json<Comment>(201, recorder, discussion, "POST", {
          body: "A reply.",
          parentCommentId: root.id,
        });
        await json(404, reader, discussion, "POST", {
          body: "Nested reply",
          parentCommentId: reply.id,
        });
        await json(201, maker, discussion, "POST", { body: "Another root" });
        const listing = await mcp(reader, "subspace_list_decision_comments", {
          decisionId: proposed.id,
          limit: 1,
        });
        expect(listing.items).toMatchObject([{ id: root.id, replyCount: 1 }]);
        expect(
          await json(
            200,
            reader,
            `${discussion}?limit=1&cursor=${encodeURIComponent(listing.nextCursor)}`,
          ),
        ).toMatchObject({ items: [{ body: "Another root" }], nextCursor: null });
        await json(400, reader, `${item}/replies?cursor=${encodeURIComponent(listing.nextCursor)}`);
        expect(await json(200, admin, `${item}/delete`, "POST", { version: 2 })).toMatchObject({
          version: 3,
          body: "",
          deletedAt: expect.any(String),
          replyCount: 1,
        });
        expect(await json(200, reader, `${item}/replies`)).toMatchObject({ items: [reply] });
        expect(await json(200, reader, discussion)).toMatchObject({
          items: [{ id: root.id, body: "" }, {}],
        });
        expect(
          await json(200, recorder, `${discussion}/${reply.id}/delete`, "POST", { version: 1 }),
        ).toMatchObject({ version: 2, body: "", deletedAt: expect.any(String) });
        await json(409, reader, item, "PUT", { body: "Revive", version: 3 });
        expect(
          await json(200, admin, `/audit?entityType=Decision&entityId=${proposed.id}`),
        ).toMatchObject({
          items: expect.arrayContaining(
            ["decision.comment-added", "decision.comment-edited", "decision.comment-deleted"].map(
              (action) => expect.objectContaining({ action }),
            ),
          ),
        });
      });

      test("approval gates follow the live answer after rejection and reopening", async () => {
        const { admin, lead, recorder, json, mcp } = fixture;
        const project = await json<{ id: string; version: number }>(
          201,
          admin,
          "/projects",
          "POST",
          {
            key: "SPEC",
            name: "Example specification",
            requiredHumanApprovalTypes: ["spec"],
          },
        );
        const approvers = [admin.id, lead.id].sort();
        const { humanApprovalRules } = await json<{
          humanApprovalRules: { spec: { ruleVersion: string } };
        }>(200, admin, `/projects/${project.id}`, "PUT", {
          name: "Example specification",
          version: project.version,
          humanApprovalRules: { spec: { mode: "all", approvers } },
        });
        const { ruleVersion } = humanApprovalRules.spec;
        const issue = await json<{ id: string }>(201, admin, "/issues", "POST", {
          title: "Example specification",
          summary: "Review the specification.",
          projectId: project.id,
        });
        const issuePath = `/issues/${issue.id}`;
        await json(201, recorder, `${issuePath}/documents`, "POST", {
          title: "Example specification",
          type: "spec",
          content: "Review this example.",
        });
        const gate = `${issuePath}/human-approval-status`;
        const { items } = await json<Page<{ decisionReference: string }>>(200, admin, gate);
        const decision = await json<Decision>(
          200,
          admin,
          `/decisions/${items[0]!.decisionReference}`,
        );
        const vote = {
          decisionId: decision.identifier,
          status: "accepted",
          selectedOptionId: "approve-document",
          onBehalf: { agentModel: "Example model 1" },
        };
        const first = await mcp(admin, "subspace_set_decision_status", {
          ...vote,
          version: decision.version,
          approvalRuleVersion: ruleVersion,
        });
        expect(first).toMatchObject({
          status: "proposed",
          version: decision.version + 1,
          canAnswer: false,
          requiredApprovers: approvers.map((userId) => ({ userId })),
          approvalProgress: { mode: "all", ruleVersion, approvers, approvedBy: [admin.id] },
        });
        expect(first).not.toHaveProperty("decision");
        const approved = await mcp(lead, "subspace_set_decision_status", {
          ...vote,
          version: first.version,
          approvalRuleVersion: first.approvalProgress.ruleVersion,
        });
        expect(approved).toMatchObject({
          status: "accepted",
          selectedOptionId: vote.selectedOptionId,
          version: first.version + 1,
          acceptedByUserId: lead.id,
          answerProvenance: { channel: "mcpAgent", agentModel: vote.onBehalf.agentModel },
          approvalProgress: { approvedBy: [admin.id, lead.id] },
        });
        expect(await json(200, admin, gate)).toMatchObject({ allMet: true });
        const rejected = await change(
          approved,
          {
            status: "rejected",
            selectedOptionId: "request-changes",
            revisionNotes: "Review the second section.",
            reason: "The issue needs changes.",
          },
          admin,
        );
        expect(await json(200, admin, gate)).toMatchObject({
          allMet: false,
          items: [{ status: "changesRequested" }],
        });
        await change(rejected, { status: "proposed", reason: "Ask for another review." }, admin);
        expect(await json(200, admin, gate)).toMatchObject({
          allMet: false,
          items: [{ status: "proposed" }],
        });
      });

      test("a lead can revoke or reopen a readable approval after a new revision", async () => {
        const { admin, lead, recorder, json } = fixture;
        const project = await json<{ id: string }>(201, admin, "/projects", "POST", {
          key: "SPEC",
          name: "Example specification",
          leadId: lead.id,
          requiredHumanApprovalTypes: ["spec"],
        });
        const issue = await json<{ id: string }>(201, admin, "/issues", "POST", {
          title: "Example specification",
          summary: "Review the specification.",
          projectId: project.id,
        });
        const issuePath = `/issues/${issue.id}`;
        const document = await json<{ reference: string }>(
          201,
          recorder,
          `${issuePath}/documents`,
          "POST",
          {
            title: "Example specification",
            type: "spec",
            content: "Review this example.",
          },
        );
        const gate = `${issuePath}/human-approval-status`;
        const { items } = await json<Page<{ decisionReference: string }>>(200, lead, gate);
        const decision = await json<Decision>(
          200,
          lead,
          `/decisions/${items[0]!.decisionReference}`,
        );
        const approved = await accepted(decision, { selectedOptionId: "approve-document" }, lead);
        await json(200, recorder, `/documents/${document.reference}`, "PUT", {
          baseRevision: 1,
          content: "Review the updated example.",
        });

        expect(await json(200, lead, path(approved))).toMatchObject({ canChangeAnswer: true });
        await change(
          approved,
          { status: "accepted", selectedOptionId: "approve-document", reason: "Confirm" },
          lead,
          409,
        );
        const rejected = await change(approved, {
          status: "rejected",
          selectedOptionId: "request-changes",
          revisionNotes: "Review the evidence.",
          reason: "Revoke",
        });
        expect(rejected).toMatchObject({ status: "rejected", canChangeAnswer: true });
        const reopened = await change(rejected, { status: "proposed", reason: "Revisit" });
        expect(reopened).toMatchObject({ status: "proposed", canChangeAnswer: false });
        expect(await json(200, lead, gate)).toMatchObject({
          allMet: false,
          items: [{ revision: 2, status: "proposed" }],
        });

        const evidence = (revision: number) =>
          `/documents/${document.reference}/revisions/${revision}/human-approval-evidence`;
        expect(await json(200, lead, evidence(1))).toMatchObject({
          items: [
            {
              decisionId: approved.id,
              currentStatus: "proposed",
              outcomes: [
                {
                  answer: "changesRequested",
                  answeredByUserId: lead.id,
                  revisionNotes: "Review the evidence.",
                },
                { answer: "approved", answeredByUserId: lead.id },
              ],
            },
          ],
          nextCursor: null,
        });
        expect(await json(200, lead, evidence(2))).toMatchObject({
          items: [{ currentStatus: "proposed", outcomes: [] }],
        });
        await json(404, lead, evidence(3));
      });
    },
  );
}
