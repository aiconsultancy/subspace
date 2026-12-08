CREATE INDEX `agent_credentials_revoked_fingerprint` ON `agent_credentials` (`fingerprint`) WHERE "agent_credentials"."revoked_at" is not null;
