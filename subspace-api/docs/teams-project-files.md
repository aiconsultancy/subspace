# Project files in Teams

This optional group chat tab adds files to one project and lists the
signed-in person's own project uploads, including files they added outside
Teams. The list omits other uploaders, user profiles and download URLs.
**Files are shared with the project.** Anyone with normal project file
access can still read them. An ATT reference names a file. It grants no
access by itself.

## Prepare one installation

1. Build the web app and serve its output through the API on a public HTTPS
   origin. Keep the tab and API on that same origin. Only the enabled
   `/teams-files.html` entry permits Teams framing. Keep that page's CSP
   and avoid setting a conflicting frame restriction at your proxy.
   The [tab framing policy](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/tab-requirements)
   allows `https://teams.microsoft.com`, `https://*.teams.microsoft.com` and
   `https://*.cloud.microsoft`. This package targets Teams group chats.
   It does not enable other Microsoft 365 hosts.
2. Register a dedicated single-tenant Entra application for
   [Teams tab SSO](https://learn.microsoft.com/en-us/microsoftteams/platform/tabs/how-to/authentication/tab-sso-register-aad).
   Request v2 access tokens, set the application ID URI to
   `api://<host>/<client-id>`, expose delegated scope `access_as_user`
   and preauthorise the Teams web and desktop/mobile clients. Give the
   API its own separate audience. Use UUIDs for both audience settings. Store the tab application's credential
   only on the server.
3. Build the Teams package from `subspace-web` after installing the pinned
   dependencies and Playwright Chromium. Supply real app IDs and your
   public developer and policy pages. The Teams app ID identifies the
   package. The client ID identifies the dedicated Entra application.

   ```sh
   mise exec -- node scripts/teams-package.ts \
     --origin https://tracker.example.com \
     --app-id "$TEAMS_APP_ID" --client-id "$TEAMS_CLIENT_ID" \
     --developer Example --website https://example.com \
     --privacy https://example.com/privacy --terms https://example.com/terms \
     --output /tmp/teams-files.zip
   ```

4. Install the package in the intended group chat. Grant its two
   [chat-specific application permissions](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/resource-specific-consent)
   `ChatSettings.Read.Chat` and `ChatMember.Read.Chat`. The server uses
   Graph to verify the group chat and membership on each request. It
   needs no chat message access. The server caches only the short-lived
   application token. Membership is checked again on every call. Use a chat in the configured tenant.
5. Supply `TEAMS_FILES` as a server-side JSON object, then restart the API.
   Do not send this object to the browser or include it in the package.

   | Field                         | Value                                                       |
   | ----------------------------- | ----------------------------------------------------------- |
   | `tenantId`, `audience`        | Entra tenant UUID and dedicated application client UUID     |
   | `clientSecret`                | Server-side application credential from your secret manager |
   | `chatId`                      | Exact Teams group chat ID                                   |
   | `organisationId`, `projectId` | Target organisation and active project UUIDs                |
   | `fleetId`, `officerId`        | Assigned fleet and enrolled rear admiral UUIDs              |

   Use lowercase UUIDs. The officer needs a current API credential.
   Each person needs a verified Entra identity linked to an active member
   with project access. The tab does not create members or grant access.
   Unset `TEAMS_FILES` and restart to disable the tab. Removing the tab
   does not delete project attachments.

## Check the installation

Add the tab to the group chat. Upload a small test file and copy its
reference. Sign in as a different project member and confirm that the file
does not appear in their tab. Confirm that removing the first user from
the chat prevents another list or upload request.

The tab sends the Teams SSO bearer to `/api/v1/teams/project-files` with
the URL-encoded `chatId` query parameter. GET accepts a `cursor` from the
previous page. POST takes one multipart field named `file` and returns 201. Existing project file types, validation and the 10,000,000 byte limit
apply. Use the existing project file view for downloads and removal.

Ask an authorised MCP client to call `subspace_import_project_attachment`
with `issue` and `attachment` (the ATT reference) to copy the file to an
issue in the same project. The tool checks the caller's current access and
the original file. Repeat the request and verify that it returns the same
issue attachment. The same uploader and crew attribution, issue, file name,
content type and content hash identify a retry. Two project files with those
same values can therefore resolve to one issue attachment. Its audit entry
retains the first source. Treat all uploaded content as untrusted.

## Import a verified Teams message attachment

A trusted relay can send a Teams message attachment directly to an issue.
This flow is optional and separate from the project files tab. It requires
a relay that produces the proof described below. Configuring the API alone
does not fetch attachments from Teams.

1. Configure [signed chat operations](../README.md#enable-signed-chat-operations)
   with a Teams personal or group chat route. Enable the sender's verified
   Teams binding. Both the mapped sender and the route's rear admiral need
   write access to the issue's project.
2. In the relay, verify the Teams event, sender, intended destination and
   attachment ownership. Read the original bytes from the provider. Never
   sign a digest, download URL or source identity supplied by the agent.
   Use one stable `requestId` per message attachment, unique on this route.
3. Sign the usual `subspace:project-chat:v1` envelope using the relay's
   P-256 key. Include `routeId`, `generation`, `appId`, `tenantId`,
   `conversationId`, `conversationKind`, `actorId`, `requestId`, `sourceAt`
   (original event time in Unix milliseconds, at most five minutes old or
   30 seconds ahead) and `observedAt` (Unix seconds within one minute).
   Set both `purpose` and `action` to `importTeamsAttachment`. Omit
   `admissionId`. Set `input` to an object containing exactly `issue` (issue
   key or UUID), `fileName`, `contentType` and `sha256` (lowercase hexadecimal
   digest of the original bytes).
4. Have the enrolled rear admiral use its own signed API credential to call
   `subspace_import_teams_attachment` on the main MCP listener. Pass
   `routeId`, `issue`, `fileName`, `contentType`, canonical `base64` file bytes,
   the base64 UTF-8 JSON `payload` and the base64 ES256 `signature` over the
   decoded payload (IEEE P1363). Keep the relay key and bearer secret in the
   relay. The API accepts up to 10,000,000 bytes per attachment. PNG, JPEG,
   GIF and WebP become issue images. Other supported issue documents become
   files. The usual file name, type and content checks apply.

Use the returned `mediaId` and `markdownReference` on that issue. Publication
records the officer's `issue.attachmentAdded` audit event with `source` set to
`teams`, the mapped `sourceUserId` and a `sourceRequestHash`. The API checks
both parties' access before storage and again before publication. A retry
with the same proof returns the same active attachment while the event is
fresh and access still holds. The relay may refresh `observedAt` and re-sign
the same intent. A conflicting retry or a concurrent publication can return 409.
Receipts expire after 24 hours. Treat all imported content as untrusted.
