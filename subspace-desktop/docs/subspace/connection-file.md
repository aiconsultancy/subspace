# The connection file

The downloaded Subspace app signs in to an API on this computer,
`http://127.0.0.1:3000`, as the local development stack and the fleet
installer's tunnel provide. To point the same download at a hosted API and
its sign-in instead, without building the app yourself, put a connection file
beside the app's settings.

## Where it goes

`connection.json`, in the folder that holds the app's `config.json`:

| System | Path |
| --- | --- |
| macOS | `~/Library/Application Support/subspace/connection.json` |
| Linux | `$XDG_CONFIG_HOME/subspace/connection.json`, by default `~/.config/subspace/connection.json` |
| Windows | `%APPDATA%\subspace\connection.json` |

When an existing `config.json` is in `~/.config/subspace/` on macOS or
Windows, the app uses that folder, and the connection file goes there too. A
pre-release channel uses its own folder, such as `subspace-nightly`.

The app reads the file when it starts. Without it, the app behaves as before.

## What it holds

One JSON object. Every setting is optional; one the file leaves out keeps the
app's built-in value.

```json
{
  "api_url": "https://api.example.com",
  "identity_provider": "workos",
  "workos_client_id": "client_00000000000000000000000000"
}
```

| Setting | Meaning |
| --- | --- |
| `api_url` | The Subspace API: HTTPS, or HTTP to this computer only (`127.0.0.1`, `[::1]` or `localhost`), optionally ending in `/api` |
| `identity_provider` | `workos`, `entra`, `dev`, `pairing`, or empty for no sign-in |
| `pairing_transport` | `embedded` (the default) for app-managed Headscale, or `system` to use a private network already connected in the operating system. This setting is only read from the file. |
| `workos_client_id` | The WorkOS AuthKit client ID, such as `client_00000000000000000000000000` |
| `workos_api_url` | The WorkOS API; the default is `https://api.workos.com` |
| `workos_redirect_port` | A fixed loopback port for WorkOS's redirect, as text or a number |
| `entra_tenant_id`, `entra_client_id` | The Microsoft Entra tenant and its public-client registration, such as `00000000-0000-0000-0000-000000000000` |
| `entra_authority` | The Entra authority; the default is `https://login.microsoftonline.com` |
| `entra_api_scope` | The API's delegated scope, such as `api://00000000-0000-0000-0000-000000000000/API.Access`; needed with `entra` whenever the app has an API address |
| `dev_email`, `dev_name`, `dev_organisation` | Who development sign-in (`dev`) signs in as |
| `nett_api_url` | A NETT build's API; other builds refuse it |

The rules are those of the same-named `SUBSPACE_*` environment variables
([Identity providers and the API URL](../../README.md#identity-providers-and-the-api-url)),
and an environment variable wins over the file: a variable can complete or
correct the file, and an empty one, such as `SUBSPACE_IDENTITY_PROVIDER=`,
turns the file's setting off for that run. With `workos` or `entra`, the app
asks you to sign in when it opens; with `dev`, it signs in by itself.
Development sign-in only ever reaches an API on this computer: set to an API
on another computer, the app opens, and Issues and Decisions say **Sign-in
unavailable** and why.

The file holds public addresses and client IDs only. Never put a secret,
token or password in it: none of the settings is one, and the app does not
need one.

It cannot change what the app was built with: whether it has an API at all,
its name, title, logo or where it updates from. For those,
[make your own build](../build-your-own.md).

## The build with no API backend

The `-NoAPI` download has no API and nothing to sign in to. It refuses a
connection file that would switch an API or sign-in on, the same way it
refuses the environment variables; a file with no such setting, or only
empty ones, is fine.

Both apps keep their settings in the same folder and read the same file. If
you move from the standard app to the `-NoAPI` one while the file sets an
API or sign-in, the `-NoAPI` app does not start: it shows the start-up
problem window naming the file. Rename or remove the file before moving,
and put it back when you move again.

## When something is wrong

If the file cannot be read, is not JSON, names a setting it cannot hold or
breaks a rule once the environment variables apply, the app does not
start. The file's values are checked after the variables, so a variable can
correct one. A problem is the file's when the setting at fault took its
value from the file, and the variable's otherwise. That includes a sign-in setting
sign-in could not use, such as `"WorkOS"` for `workos` (names are lower
case) or a malformed `workos_api_url`. If the window offers **Set up this
device**, use it to correct the pairing settings. For other file errors,
Subspace names the file and the problem. Select the text or use **Copy
details**, then quit before correcting the file. A headless command prints
the problem instead. `subspace upgrade`, `subspace about` and
`subspace --version` read no settings and work whatever the file holds.

If Subspace cannot restore an interrupted setup, keep `connection-setup.json`
and any backups beside it in place. Share the startup diagnostic with your
administrator, not the backup files: they may contain credentials.

## Embedded private access

On a paired computer, ask the operator to create a **device invite** in
**Settings → Headscale**. Open Subspace on the new device, choose **Import a
device invite**, and select the saved file. Check the server address before
choosing **Save and continue**. Keep the invite private and use it once.

For a headless installation, import the file from a terminal instead:

```sh
subspace --import-enrolment /path/to/subspace-enrolment.json
```

On macOS, use the executable at `Subspace.app/Contents/MacOS/subspace` if
`subspace` is not on your path.

### Use an existing private network

If Tailscale, Cloudflare WARP or another private network already routes your
device to the deployment, connect it before opening Subspace. In the setup
window, choose **Use an existing private network** and check the Subspace
API address. If the window asks for an invite, have a paired user choose
**Create sign-in invite…** in **Settings → Headscale**. Use **Choose sign-in
invite…** to select that file, then **Save and continue**. A device already
paired with the same API does not need a new invite.

For a headless installation, use:

```json
{
  "api_url": "https://api.example.com",
  "identity_provider": "pairing",
  "pairing_transport": "system"
}
```

Use the deployment's actual HTTPS API origin. If you need a sign-in invite,
put the file beside `connection.json` as `device-invite` with owner-only
permissions (`chmod 600 device-invite` on macOS and Linux). Open Subspace
to redeem it.

The operating system must also provide DNS and reachability for the IRC
and fleet services you use. The app does not start its Headscale helper or
apply routes from `embedded-network.json` in `system` mode. If an embedded
Headscale connection fails, Subspace does not switch to `system` mode.
For manually configured fleet Space addresses, use `fleet-sites.json` in
the profile directory, with the same object as the `fleet_sites` field
below.

### Configure embedded Headscale

Builds with the embedded network helper can join a Headscale network from
Subspace. Put `embedded-network.json` beside `connection.json`, which
supplies the original HTTPS API origin. Use the service's original names and
private addresses so Subspace can verify its TLS certificates.

For a development build, compile the Go module in
`products/subspace/network-helper` for the desktop's target and set
`SUBSPACE_EMBEDDED_NETWORK_HELPER` to the absolute path of the resulting
executable before building the desktop app.

```json
{
  "control_url": "https://headscale.example.com",
  "api_address": "10.20.0.4",
  "irc_host": "irc.example.com",
  "irc_port": 6697,
  "irc_address": "10.20.0.5",
  "operator_https": {
    "https://stargate.example.com": "10.20.0.6",
    "https://sessions.example.com": "10.20.0.6",
    "https://models.example.com": "10.20.0.6",
    "https://previews.example.com": "10.20.0.6"
  }
}
```

Put the device's one-use Headscale key in `embedded-network.key` in the same
folder, readable only by your user. Subspace consumes the key when enrolment
succeeds and keeps the device identity in that profile.

The optional `operator_https` entries enable exact port-443 HTTPS origins.
The Headscale operator policy controls which devices may reach them, and
each service still checks its own credentials. On macOS these origins
work in Fleet Console, AgentsView and Web Spaces. **Open in Browser** and
links from Subspace open the configured origins in a separate Google Chrome
window using the app's private connection. Keep Subspace open while using
that window. The ordinary browser profile keeps its own network settings.

For Stargate's [managed read route](../../../docs/headscale.md#fleet-service-access),
keep its registered HTTPS origin in `operator_https` and remove that origin from
`headscale_service_auth`. Desktop obtains and renews a fleet read session through
your Subspace account. The origin registered on the API host determines where
Desktop can send the session.

### More than one fleet

Put service origins on the coordinator that reaches them. Add HTTPS origins
on the primary coordinator to `operator_https`. Add any further TLS IRC
endpoints on that coordinator under `additional_irc` as a map from
`ircs://hostname:port` to the private address. When another fleet uses a
different coordinator, add it under `additional_networks`. The configured
Subspace API and the primary IRC endpoint can serve several fleets.

For example, these fields can be added to the profile above:

```json
{
  "additional_networks": [{
    "control_url": "https://headscale-other.example.com",
    "operator_https": {
      "https://stargate-other.example.com": "10.20.0.6",
      "https://sessions-other.example.com": "10.20.0.6"
    }
  }],
  "fleet_sites": {
    "11111111-1111-4111-8111-111111111111": {
      "agentsview": "https://sessions.example.com/",
      "cli_proxy_api": "https://models.example.com/management.html",
      "previews": "https://previews.example.com/"
    },
    "22222222-2222-4222-8222-222222222222": {
      "agentsview": "https://sessions-other.example.com/"
    }
  }
}
```

Use the fleet IDs from the Subspace API. The Fleet Console uses the Stargate
URL recorded for each fleet. The `fleet_sites` entries tell Desktop which
other service Spaces to show when you select an initiative on that fleet.
Omit a service that is unavailable. AgentsView saves its API key for the
selected address. The API and IRC use their own authentication.

A TLS address must belong to one coordinator. Different coordinators may
use the same private IPs. Each additional coordinator has its own state
directory alongside the connection file, named `embedded-<host>-<port>`.
Place its one-use key inside that directory as `embedded-network.key`, with
the directory and key accessible only to your user. The app joins an
additional network when one of its routes is used.

For the one-VM demo, `./install.sh --local-demo` writes the private Desktop
profile. The `pairing` identity provider automatically redeems the owner invite
on the first launch. Desktop keeps the device key in the owner's private
profile and signs each API request. The local coordinator, API and IRC
certificates are pinned to their respective routes in the profile.

Use `SUBSPACE_DESKTOP_DIR` with an absolute path to open a separate
connection profile. The installer's profile may be checked by running the
bundled Desktop executable with `--check-local-demo`.


When the workstation already has private networking, such as an organisation
VPN, put optional service addresses in `fleet-sites.json` next to
`connection.json`. Use the fleet ID as the key. Desktop uses the workstation's
network and keeps each service's existing authentication. For example:

```json
{
  "00000000-0000-4000-8000-000000000001": {
    "agentsview": "https://sessions.example.com/",
    "cli_proxy_api": "https://models.example.com/management.html",
    "previews": "https://previews.example.com/p/example/"
  }
}
```

An embedded Headscale profile takes precedence and requires the exact routes
listed in that profile.

[OfficerCode](../../../docs/headscale.md#officercode) uses the `officer_code`
map in the fleet's `fleet_sites` entry in `embedded-network.json`. Each officer
entry has a `name` and a distinct HTTPS `url`. Merge the installer-generated
profile fragments into the fleet service settings and the matching coordinator's
`operator_https` map. When more than one fleet has OfficerCode routes, choose
one in the macOS Space. OfficerCode signs its WebView in using the paired
administrator device and does not use the active initiative.
