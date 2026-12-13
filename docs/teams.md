# Connect a fleet to Microsoft Teams

The fleet's **rear admiral** can talk to your stakeholders in Microsoft Teams.
**Teams bots cannot message each other**, a Teams limitation, so captains
cannot coordinate through Teams; they stay on IRC, and crew work only through
their captain. This guide connects
the rear admiral. In our reference setup a captain also has its own Teams
bot for working with people, which this installer doesn't configure. If your
stakeholders use Slack, [Slack](slack.md) is simpler.

Teams needs more than Slack:

- **An Azure VM.** Stargate signs its replies with a user-assigned managed
  identity through Azure's metadata service. There is no bot secret.
- **One public HTTPS callback.** Microsoft's Bot Service delivers messages to
  `https://<your-host>/api/messages`. Publish **only** that path, and send it to
  Stargate's private Unix socket. Everything else on the VM stays private.
  Stargate verifies every request's Bot Framework signature, so the callback
  needs no other gate. Do not put an identity login (such as Cloudflare Access)
  in front of it, because Microsoft's servers cannot sign in.

Coding agents: walk the user through this, and ask before creating Azure
resources or a public hostname. Never weaken the VM's lockdown for Teams; the
callback arrives through an outbound tunnel.

## 1. Identity and Azure Bot

Use your own resource group, names and IDs:

```sh
az identity create -g <resource-group> -n fleet-teams-bot
az vm identity assign -g <resource-group> -n <fleet-vm> \
  --identities "$(az identity show -g <resource-group> -n fleet-teams-bot --query id -o tsv)"
az bot create -g <resource-group> -n <bot-name> --app-type UserAssignedMSI --sku F0 \
  --appid "$(az identity show -g <resource-group> -n fleet-teams-bot --query clientId -o tsv)" \
  --tenant-id "$(az account show --query tenantId -o tsv)" \
  --msi-resource-id "$(az identity show -g <resource-group> -n fleet-teams-bot --query id -o tsv)" \
  --endpoint https://teams-bot.example.com/api/messages
az bot msteams create -g <resource-group> -n <bot-name>
```

Give the identity no other Azure roles. The lockdown blocks the agents' Linux
users from Azure's metadata service, but Stargate's gateway user needs it for
the bot, and a rear admiral on the Claude Agent SDK runs as that user. Keep the
identity limited to the bot. With `--key-vault` on the same VM, setup refuses
Teams for a Claude Agent SDK rear admiral, which would share that user; use an
OpenCode rear admiral or separate VMs.

## 2. The Teams app

In the [Teams Developer Portal](https://dev.teams.microsoft.com/), create an
app named after the rear admiral. Under **App features > Bot**, choose
**Enter a bot ID** and use the identity's client ID. Allow the **Personal**
scope, and **Team** and **Group chat** if the rear admiral should work in
channels. Publish it to your organisation, or upload it as a custom app.

## 3. Collect the IDs

- **People:** Entra object IDs of everyone allowed to talk to the rear admiral:
  `az ad user show --id person@example.com --query id -o tsv`.
- **Channels (optional):** in Teams, use **Get link to channel**. The URL holds
  the channel ID (`19:…@thread.tacv2`, URL-encoded).
- **Tenant ID:** `az account show --query tenantId -o tsv`.

## 4. Publish only the callback

With Cloudflare Zero Trust, add a public hostname to the fleet's tunnel (see
[Private access](private-access.md#cloudflare-zero-trust)) that sends exactly
`/api/messages` to Stargate's socket. Return 404 for everything else. In a
locally managed tunnel's `config.yml`:

```yaml
ingress:
  - hostname: teams-bot.example.com
    path: ^/api/messages$
    service: unix:/var/lib/subspace-fleet/teams/bot.sock
  - service: http_status:404
```

In the dashboard, choose the **UNIX** service type with the same path and
socket. `cloudflared` running as root can open the socket. If it runs as
another user, put that user in a group and set `socketGroup` below. Publish
exactly that path to that socket, and nothing else. Use `cloudflared` for
this: the fleet's web server serves private names only, so a site on it
cannot publish this public endpoint, and the fleet VM runs no other web
server.

## 5. Configure the fleet

Add the Teams settings to `/root/fleet/fleet.json` on the VM
(`./install.sh ssh`, then `sudo nano /root/fleet/fleet.json`):

```json
"stakeholders": {
  "teams": {
    "botClientId": "11111111-2222-4333-8444-555555555555",
    "tenantId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    "users": ["99999999-8888-4777-8666-555555555555"],
    "channels": []
  }
}
```

Then apply it from your computer, which re-runs setup with your saved answers
and confirms the lockdown (use the same `--target` as the install, if any):

```sh
./install.sh --yes
```

For personal-chat documents, add `"attachmentFileHosts": ["contoso-my.sharepoint.com"]`
to `stakeholders.teams`, using your tenant's exact download hostname. This requires
Stargate v0.50.0 or a compatible release declaring `teamsAttachmentFiles: 1`. The VM needs HTTPS access
to each host. The existing bot managed identity requests a token for that exact
host. You can configure up to four lowercase SharePoint hosts.

Apply the change from your computer with `./install.sh --yes`, using the same
`--target` as the install, if any. To replace an older Stargate pin saved by
guided setup, run `./install.sh --yes --stargate-ref latest` to track the
newest release, or pass the full commit SHA of a compatible release to
`--stargate-ref` to keep a pin.

To turn off personal-chat document intake, remove `attachmentFileHosts` from
`stakeholders.teams` or set it to `[]`, then reapply with `./install.sh --yes`.

Set `supportsFiles: true` on the bot in the Teams app package, keep the personal
scope, increment the app version, and submit the package for your tenant's
approval. From 15 January 2027, add the read-only `File.ReadSelected.User`
resource-specific consent permission and publish the updated package by
1 March 2027. [Microsoft Teams file authentication](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/bots-filesv4#authenticate-bot-file-requests)

With an OpenCode rear admiral, setup gives the shared Stargate gateway
(`ss-fleet-gateway`) access to the metadata service before starting it.
With a Claude Agent SDK rear admiral, setup gives access to the rear
admiral's own Linux account, which runs the gateway. Other officer
accounts stay blocked, including crew running as their captains. Setup
uses the fleet configuration for both the first install and updates.
Teams replies and file downloads use this access to get managed identity
tokens.

To use Teams with the installer's Key Vault integration on the same VM,
use an OpenCode rear admiral. The Claude Agent SDK rear admiral shares the
gateway's access to the VM's managed identity.

Watch the gateway on the VM (`./install.sh ssh`):

```sh
sudo journalctl --namespace=subspace-fleet -u subspace-fleet-gateway.service -f
```

Send the bot a personal message from an allowed account. Stargate refuses
other tenants, people and channels, and messages from bots.

## Notes

- **Slack and Teams together:** both can be configured for the same rear
  admiral; see [Slack](slack.md).
- **Approvals in Teams:** Stargate can offer native permission decisions to
  chosen allowed users. See
  [Stargate's Teams guide](https://github.com/aiconsultancy/stargate/blob/fcf6ac75d9c780878c06c8b49fb160e4a27832ff/docs/teams.md),
  which also covers authentication and delivery in detail.
- **Several fleets:** each fleet's rear admiral needs its own Azure Bot,
  identity, Teams app and callback hostname.
