import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { testDatabase } from "./entra-stack";
import { chatLinksFixture } from "./chat-links-fixture";
for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `project chat links and live enrolment on ${engine}`,
    async () => {
      const {
        call,
        admin,
        member,
        adminId,
        userId,
        officerId,
        slack,
        teams,
        execute,
        run,
        enrol,
        close,
        challenge,
        adminSubject,
      } = await chatLinksFixture(engine);
      try {
        const pair = (code: string, target = slack) => run((links) => links.pair(target, code));
        const verify = (target = slack) => run((links) => links.verify(target));
        const refused = { status: 403 };
        await call(404, member, "/project-chat/slack/unknown/challenge");
        await call(204, member, "/project-chat/slack/retired/links/" + userId, "DELETE");
        const expired = await challenge();
        await execute("update project_chat_challenges set expires_at=1");
        await expect(pair(expired)).rejects.toMatchObject(refused);
        await enrol("a");
        await expect(pair(expired)).rejects.toMatchObject(refused);
        const superseded = await challenge();
        const code = await challenge();
        expect(code).toMatch(/^[a-f0-9]{48}$/u);
        await expect(pair(superseded)).rejects.toMatchObject(refused);
        await expect(pair(code, { ...slack, userId: adminId })).rejects.toMatchObject(refused);
        await pair(code);
        const first = await verify();
        await expect(verify({ ...slack, actorId: "other" })).rejects.toMatchObject(refused);
        await expect(verify({ ...slack, fleetId: randomUUID() })).rejects.toMatchObject(refused);
        const revoke = "/project-chat/slack/T1/links/";
        await call(403, member, revoke + adminId, "DELETE");
        await call(204, member, revoke + userId, "DELETE");
        await expect(verify()).rejects.toMatchObject(refused);
        await expect(pair(code)).rejects.toMatchObject(refused);
        await pair(await challenge());
        const second = await verify();
        expect(second).not.toBe(first);
        await execute(
          "update agent_credentials set revoked_at=" + (engine === "sqlite" ? "1" : "now()"),
        );
        await expect(verify()).rejects.toMatchObject(refused);
        await enrol("b");
        expect(await verify()).not.toBe(second);
        const binding = "/project-chat/teams/bindings/" + userId;
        await call(403, member, binding, "PUT", { enabled: true });
        await call(200, admin, binding, "PUT", { enabled: true });
        const linked = await verify(teams);
        await call(200, admin, binding, "PUT", { enabled: true });
        expect(await verify(teams)).toBe(linked);
        await call(403, admin, "/project-chat/teams/bindings/" + adminId, "PUT", { enabled: true });
        await call(403, admin, "/project-chat/slack/T1/challenge");
        await expect(verify({ ...teams, actorId: adminSubject })).rejects.toMatchObject(refused);
        await execute("update users set active=false where id=$1", officerId);
        await expect(verify(teams)).rejects.toMatchObject(refused);
        await execute("update users set active=true where id=$1", officerId);
        await call(200, admin, binding, "PUT", { enabled: false });
        await expect(verify(teams)).rejects.toMatchObject(refused);
        await call(200, admin, binding, "PUT", { enabled: true });
        expect(await verify(teams)).not.toBe(linked);
        // A paired account can link its verified provider identity, unlink it and link it again.
        await execute("update organisations set provider='pairing'");
        await expect(verify(teams)).rejects.toMatchObject(refused);
        const linkIdentity = () =>
          execute(
            "insert into member_identities(organisation_id,user_id,provider,external_organisation,subject) values ($1,$2,'entra',$3,$4)",
            teams.organisationId,
            userId,
            teams.tenantId,
            teams.actorId,
          );
        await linkIdentity();
        const previous = await verify(teams);
        await execute("delete from member_identities");
        await expect(verify(teams)).rejects.toMatchObject(refused);
        await linkIdentity();
        expect(await verify(teams)).not.toBe(previous);
        await execute("update initiatives set archived=true");
        await expect(verify(teams)).rejects.toMatchObject(refused);
      } finally {
        await close();
      }
    },
    30000,
  );
}
