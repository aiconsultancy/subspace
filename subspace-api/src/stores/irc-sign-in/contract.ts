import type { Effect } from "effect";
import type { Provider } from "../../config";
import type { agentCredentials, users } from "../../schema";
import type { KeyTokenStore, KeyTokenStoreError } from "../key-token/store";

export type IrcOrganisation = { provider: Provider; externalOrganisation: string };
type Scopes = (typeof agentCredentials.$inferSelect)["scopes"];
/** An active key's scopes, and whether `touch` would update it now by the database clock. */
type ActiveCredential = { scopes: Scopes; stampDue: boolean };
type Certificate = Pick<typeof users.$inferSelect, "agentRank" | "active" | "username"> &
  ActiveCredential & { credentialId: string; userId: string };
type Account = Pick<typeof users.$inferSelect, "organisationId" | "active" | "username"> & {
  provider: Provider;
  externalId: string;
};
type Query<A> = Effect.Effect<A, KeyTokenStoreError>;

export type IrcSignInStore = {
  certificates: (org: IrcOrganisation, fingerprint: string) => Query<readonly Certificate[]>;
  account: (userId: string) => Query<Account | undefined>;
  administrators: (org: IrcOrganisation) => Query<readonly Pick<Account, "username">[]>;
  headquarters: (
    org: IrcOrganisation,
  ) => Query<{ organisationId: string | undefined; multipleFleets: boolean; accounts: string[] }>;
  activeCredential: (
    organisationId: string,
    userId: string,
    credentialId: string,
  ) => Query<ActiveCredential | undefined>;
  touch: KeyTokenStore["touch"];
};
