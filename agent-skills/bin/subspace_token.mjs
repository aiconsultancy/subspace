#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process';
import {
  createHash, createPrivateKey, randomBytes, randomUUID, sign, X509Certificate,
} from 'node:crypto';
import { once } from 'node:events';
import {
  accessSync, chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

export class TokenError extends Error {}

export const HOME = resolve(settingValue(process.env.SUBSPACE_HOME) ?? join(homedir(), '.subspace'));
const settingsPath = join(HOME, 'agent.json');
const defaultApi = 'http://127.0.0.1:3000';
const defaultWorkos = 'https://api.workos.com';
const windows = process.platform === 'win32';
const scriptPath = fileURLToPath(import.meta.url);
const providers = ['pairing', 'workos', 'entra', 'dev'];
const notSetUp = 'Subspace is not set up on this computer yet. Use the subspace-setup skill: it asks for your Subspace API address and connects this agent.';
const routeFailure = "Subspace MCP request failed. Check this computer's route to the Subspace API.";
const runFile = promisify(execFile);
const hostedAgent = new HttpsAgent({ proxyEnv: process.env, keepAlive: true, timeout: 5000 });

function settingValue(value) {
  const trimmed = value?.trim();
  return trimmed && !/^\$\{[^{}]+\}$/.test(trimmed) ? trimmed : undefined;
}

function readSettings(path, required = false) {
  let values;
  try {
    values = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (!required) return {};
      throw new TokenError(`Cannot find ${path}.`);
    }
    throw new TokenError(`Cannot read ${required ? path : 'agent.json'} as JSON.`);
  }
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new TokenError('agent.json must contain a JSON object.');
  }
  return values;
}

function getSetting(values, name, useEnv) {
  const local = Object.hasOwn(values, name) ? values[name] : undefined;
  const value = (useEnv ? process.env[`SUBSPACE_${name.toUpperCase()}`] : undefined) ?? local;
  if (value === undefined || typeof value === 'string') return settingValue(value);
  if (name === 'workos_redirect_port' && Number.isInteger(value)) return String(value);
  throw new TokenError(`Invalid ${name} in agent.json.`);
}

function loopback(host) {
  return host === 'localhost' || host === '[::1]' || /^127\.(?:\d+\.){2}\d+$/.test(host);
}

function origin(value, setting, allowApi = false) {
  const parts = /^(https?):\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]+))?(\/[^\s]*)?$/.exec(value);
  if (parts && !/[\s\x00-\x1f\\?#]/.test(value)) {
    const [, scheme, port, path = ''] = parts;
    const validPath = path === '' || path === '/' || (allowApi && /^\/api\/?$/.test(path));
    if (validPath && (port === undefined || (Number(port) > 0 && Number(port) <= 65535))) {
      try {
        const url = new URL(value);
        if (scheme === 'https' || loopback(url.hostname)) return url.origin;
      } catch {
        // Report invalid URLs with the corresponding setting name.
      }
    }
  }
  throw new TokenError(`${setting} must be an HTTPS URL or a loopback HTTP URL.`);
}

function sameOrigin(value, apiUrl) {
  try {
    return value !== undefined && origin(value, 'api_url', true) === apiUrl;
  } catch {
    return false;
  }
}

function matchesEndpoint(pin, address) {
  try {
    const url = new URL(pin);
    return url.href === `${url.origin}/mcp` && url.origin === address;
  } catch {
    return false;
  }
}

// Use a direct connection for loopback even when Node's global agents use an environment proxy.
async function request(url, { method = 'GET', headers = {}, body, redirects = false } = {}) {
  const signal = AbortSignal.timeout(15_000);
  let address = new URL(url);
  for (let count = 0; ; count += 1) {
    const secure = address.protocol === 'https:';
    const send = secure ? httpsRequest : httpRequest;
    const agent = loopback(address.hostname) ? false : secure ? hostedAgent : undefined;
    const response = await new Promise((fulfil, reject) => {
      const attempt = retry => {
        let received = false;
        const connection = send(address, { method, headers, signal, agent }, incoming => {
          received = true;
          fulfil(incoming);
        });
        connection.on('error', error => {
          if (received) return;
          if (retry && connection.reusedSocket && !signal.aborted) attempt(false);
          else reject(error);
        });
        connection.end(body);
      };
      attempt(true);
    });
    const status = response.statusCode;
    if (!redirects || ![301, 302, 303, 307, 308].includes(status) || !response.headers.location) {
      return response;
    }
    response.destroy();
    if (count === 4) throw new TokenError('Too many HTTP redirects.');
    const next = new URL(response.headers.location, address);
    if (!['http:', 'https:'].includes(next.protocol)) throw new TokenError('Invalid HTTP redirect.');
    if (address.origin !== next.origin) {
      headers = { ...headers };
      delete headers.Authorization;
    }
    if (status === 303 || ([301, 302].includes(status) && method === 'POST')) {
      method = 'GET';
      body = undefined;
    }
    address = next;
  }
}

async function json(response, limit = Infinity) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > limit) throw new TokenError('The HTTP response is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const discoveries = new Map();

async function discover(apiUrl) {
  let response;
  try {
    response = await request(`${apiUrl}/config.json`);
  } catch {
    throw new TokenError(`Cannot reach the Subspace API at ${apiUrl} to discover sign-in settings.`);
  }
  if (response.statusCode !== 200) {
    response.destroy();
    if (response.statusCode === 404) return null;
    throw new TokenError(`The Subspace API answered HTTP ${response.statusCode} for /config.json.`);
  }
  try {
    const config = await json(response, 64 * 1024);
    if (config?.version === 1 && Array.isArray(config.providers)) return config;
  } catch (error) {
    if (error instanceof TokenError) throw error;
  }
  throw new TokenError('Cannot read the Subspace sign-in settings from /config.json.');
}

function discovery(apiUrl) {
  if (!discoveries.has(apiUrl)) discoveries.set(apiUrl, discover(apiUrl));
  return discoveries.get(apiUrl);
}

function findAz() {
  const names = windows ? ['az.cmd', 'az.exe'] : ['az'];
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    for (const name of names) {
      const file = join(entry, name);
      try {
        if (!statSync(file).isFile()) continue;
        accessSync(file, windows ? constants.F_OK : constants.X_OK);
        return file;
      } catch {
        // Continue searching PATH.
      }
    }
  }
}

function entraLogin({ tenantId }) {
  return `az login --tenant ${tenantId} --allow-no-subscriptions`;
}

function entraSettings(tenantId, scope) {
  if (typeof tenantId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(tenantId)) {
    throw new TokenError('Set entra_tenant_id to your Microsoft Entra tenant UUID.');
  }
  if (typeof scope !== 'string' || !/^[A-Za-z0-9._~:/-]{1,512}$/.test(scope)) {
    throw new TokenError('Set entra_scope to the Microsoft Entra scope for this Subspace API.');
  }
  return { tenantId, scope };
}

function jwtClaims(token) {
  if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new TokenError('Invalid access token.');
  }
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}
const entraTokens = new Map();

async function entraToken(settings) {
  const entra = settings.entra;
  const { tenantId, scope } = entraSettings(entra.tenantId, entra.scope);
  const key = `${tenantId} ${scope}`;
  const cached = entraTokens.get(key);
  if (cached && cached.exp - Date.now() / 1000 > 300) return cached.token;
  const az = findAz();
  if (!az) throw new TokenError(`Install the Azure CLI, then run ${entraLogin(entra)}.`);
  const args = ['account', 'get-access-token', '--tenant', tenantId, '--scope', scope,
    '--query', 'accessToken', '--output', 'tsv'];
  let output;
  try {
    if (windows && az.endsWith('.cmd')) {
      // cmd strips the outer quotes and uses the inner quotes around the absolute script path.
      output = await runFile(join(process.env.SystemRoot, 'System32', 'cmd.exe'),
        ['/d', '/s', '/c', `""%SUBSPACE_AZ_PATH%" ${args.join(' ')}"`], {
          env: { ...process.env, SUBSPACE_AZ_PATH: az }, timeout: 15_000, windowsVerbatimArguments: true,
        });
    } else {
      output = await runFile(az, args, { timeout: 15_000, windowsHide: true });
    }
    const token = output.stdout.trim();
    const exp = jwtClaims(token)?.exp;
    if (!Number.isInteger(exp) || exp <= Date.now() / 1000) throw new TokenError('Expired access token.');
    entraTokens.set(key, { token, exp });
    return token;
  } catch (error) {
    const code = /\bAADSTS\d+\b/.exec(`${error.stderr ?? output?.stderr ?? ''}\n${error.stdout ?? ''}`)?.[0];
    throw new TokenError(`Azure CLI sign-in unavailable${code ? ` (${code})` : ''}. Run ${entraLogin(entra)}.`);
  }
}

function pairingHint() {
  return 'Open the paired Subspace Desktop profile for this API. Check api_url and paired_profile in agent.json, then run ' +
    `node ${quoteArg(scriptPath)} --me with the same settings.`;
}

function readDevice(profile, apiUrl) {
  const path = join(profile, 'paired-device.json');
  try {
    if (!lstatSync(path).isFile() || (windows && !windowsOwnerOnly(path))) return;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) return;
      const saved = JSON.parse(readFileSync(fd, 'utf8'))[`${apiUrl}:device`];
      const device = JSON.parse(saved);
      if (typeof device?.certificate === 'string' && typeof device.key_pem === 'string') return device;
    } finally {
      closeSync(fd);
    }
  } catch {
    // An unreadable profile (including an unrelated or invalid vault) is not a match.
  }
}

function directoryEntries(path) {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

function expandHome(path) {
  return path.startsWith('~/') || (windows && path.startsWith('~\\')) ? join(homedir(), path.slice(2)) : path;
}

function findProfile(apiUrl) {
  const configRoot = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : windows ? settingValue(process.env.APPDATA)
    : settingValue(process.env.XDG_CONFIG_HOME) ?? join(homedir(), '.config');
  const override = settingValue(process.env.SUBSPACE_DESKTOP_DIR);
  const candidates = new Set(override ? [resolve(expandHome(override))] : []);
  if (configRoot) {
    for (const { name } of directoryEntries(configRoot).filter(entry => entry.isDirectory())) {
      if (name.startsWith('subspace')) candidates.add(resolve(configRoot, name));
    }
  }
  const matches = [...new Set([...candidates].filter(path => readDevice(path, apiUrl)).map(path => realpathSync(path)))];
  if (matches.length > 1) throw new TokenError('Several paired Desktop profiles match this API. Set paired_profile in agent.json.');
  return matches[0];
}

function pairingToken(settings) {
  const { apiUrl, pairedProfile } = settings;
  const device = readDevice(pairedProfile, apiUrl);
  if (!device) throw new TokenError(`Cannot read an owner-only paired device for this API. ${pairingHint()}`);
  try {
    const cert = new X509Certificate(device.certificate);
    const key = createPrivateKey(device.key_pem);
    if (key.asymmetricKeyType !== 'ed25519' || !cert.checkPrivateKey(key)) throw new TokenError('Invalid device key.');
    const fingerprint = createHash('sha256').update(cert.raw).digest('hex');
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const header = encode({ alg: 'EdDSA', typ: 'subspace-device+jwt', kid: fingerprint });
    const claims = encode({ iss: 'subspace-device', sub: fingerprint, aud: apiUrl,
      iat: now, exp: now + 120, jti: randomUUID() });
    const message = `${header}.${claims}`;
    return `${message}.${sign(null, Buffer.from(message), key).toString('base64url')}`;
  } catch {
    throw new TokenError('Could not sign with the saved Subspace device key. Check the Desktop profile.');
  }
}

function workosSettings(clientId, apiUrl, port = '0') {
  if (typeof clientId !== 'string' || !/^client_[A-Za-z0-9]{1,121}$/.test(clientId)) {
    throw new TokenError('Set workos_client_id to your WorkOS AuthKit client ID.');
  }
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) {
    throw new TokenError('workos_redirect_port must be between 0 and 65535.');
  }
  return { clientId, apiUrl: origin(apiUrl, 'workos_api_url'), redirectPort: Number(port) };
}

function resolveProvider(requested, config, profile) {
  if (requested === 'auto') {
    if (profile && config?.pairing) return 'pairing';
    const available = config?.providers.filter(entry => providers.includes(entry?.kind) && entry.kind !== 'pairing') ?? [];
    const usable = available.find(({ kind }) => kind !== 'entra' || findAz());
    if (usable) return usable.kind;
    if (available[0]?.kind === 'entra') throw new TokenError('Install the Azure CLI to sign in to this Subspace API.');
    if (config?.pairing) throw new TokenError(`Pair this computer in Subspace Desktop. ${pairingHint()}`);
    throw new TokenError('No Subspace sign-in method was discovered. Check the API address or pass --sign-in.');
  }
  const offered = requested === 'pairing' ? config?.pairing : config?.providers.some(entry => entry?.kind === requested);
  if (config && !offered) throw new TokenError(`This Subspace API does not offer ${requested} sign-in.`);
  return requested;
}
const signInOptions = new WeakMap();

function settingsInput({ configFile, apiUrl, signIn } = {}) {
  configFile = settingValue(configFile) ?? null;
  apiUrl = settingValue(apiUrl);
  signIn = settingValue(signIn);
  if (configFile && apiUrl) throw new TokenError('--config and --api-url cannot be used together.');
  const values = readSettings(configFile ?? settingsPath, Boolean(configFile));
  const savedApi = getSetting(values, 'api_url', !configFile);
  const address = apiUrl ? origin(apiUrl, 'api_url', true)
    : savedApi ? origin(savedApi, 'api_url', true) : defaultApi;
  const useSaved = !apiUrl || sameOrigin(savedApi, address);
  const setting = name => useSaved ? getSetting(values, name, !configFile) : undefined;
  return { address, apiUrl, configFile, savedApi, signIn, setting };
}

export async function loadSettings(options = {}) {
  return resolveSettings(settingsInput(options));
}

async function resolveSettings({ address, apiUrl, configFile, savedApi, signIn, setting }) {
  const requested = signIn ?? setting('identity_provider') ?? (apiUrl || savedApi ? 'auto' : 'dev');
  if (requested !== 'auto' && !providers.includes(requested)) {
    throw new TokenError('identity_provider must be auto, pairing, workos, entra or dev.');
  }
  const needsDiscovery = requested === 'auto'
    || (requested === 'pairing' && !setting('paired_profile'))
    || (requested === 'workos' && (!setting('workos_client_id') || !setting('workos_api_url')))
    || (requested === 'entra' && (!setting('entra_tenant_id') || !setting('entra_scope')));
  const config = needsDiscovery ? await discovery(address) : undefined;
  let profile;
  let discoveredProfile;
  if (requested === 'pairing' || (requested === 'auto' && config?.pairing)) {
    const configured = setting('paired_profile');
    profile = configured ? expandHome(configured) : findProfile(address);
    if (profile && !isAbsolute(profile)) {
      throw new TokenError('Set paired_profile to the absolute path of the paired Subspace Desktop profile.');
    }
    if (!configured) discoveredProfile = profile;
    else if (requested === 'auto' && !readDevice(profile, address)) profile = undefined;
  }
  const provider = resolveProvider(requested, config, profile);
  const settings = { apiUrl: address, mcpUrl: `${address}/mcp`, provider, configFile };
  signInOptions.set(settings, { apiUrl: apiUrl && address, signIn, discoveredProfile });
  if (provider === 'pairing') {
    if (!profile) throw new TokenError(`Cannot find a paired Desktop profile for this API. ${pairingHint()}`);
    settings.pairedProfile = profile;
  } else if (provider === 'workos') {
    const offered = config?.providers.find(entry => entry?.kind === 'workos');
    const authority = offered?.apiHostname ? `https://${offered.apiHostname}` : defaultWorkos;
    settings.workos = workosSettings(setting('workos_client_id') ?? offered?.clientId,
      setting('workos_api_url') ?? authority, setting('workos_redirect_port'));
  } else if (provider === 'entra') {
    const offered = config?.providers.find(entry => entry?.kind === 'entra');
    settings.entra = entraSettings(setting('entra_tenant_id') ?? offered?.tenantId, setting('entra_scope') ?? offered?.scope);
  } else {
    settings.dev = { email: setting('dev_email') ?? 'developer@example.com',
      organisation: setting('dev_organisation') ?? 'local' };
  }
  return settings;
}

export function readEnv(path) {
  let lines;
  try {
    lines = readFileSync(path, 'utf8').split(/\r?\n/);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') return {};
    throw error;
  }
  const entries = [];
  for (const line of lines) {
    const equals = line.indexOf('=');
    const key = equals === -1 ? line : line.slice(0, equals);
    if (key && !key.startsWith('#')) entries.push([key.trim(), equals === -1 ? '' : line.slice(equals + 1).trim()]);
  }
  return Object.fromEntries(entries);
}

function isFile(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function installedTarget(name) {
  name = settingValue(name) ?? settingValue(readEnv(join(HOME, 'agents.env')).SUBSPACE_TARGET) ?? 'subspace-fleet';
  const targets = join(HOME, 'targets');
  const path = join(targets, name);
  if (!isFile(join(path, 'summary.env'))) {
    throw new TokenError(`no installed fleet '${name}' under ${targets}. Run the installer first.`);
  }
  return path;
}

export function targetDir(name) {
  try {
    return installedTarget(name);
  } catch (error) {
    console.error(`subspace: ${oneLine(error)}`);
    process.exit(1);
  }
}

export function isConfigured() {
  return existsSync(settingsPath) || Boolean(settingValue(process.env.SUBSPACE_API_URL)
    || settingValue(process.env.SUBSPACE_IDENTITY_PROVIDER))
    || directoryEntries(join(HOME, 'targets')).some(({ name }) => isFile(join(HOME, 'targets', name, 'summary.env')));
}
const jsonHeaders = { Accept: 'application/json', 'Content-Type': 'application/json' };

export async function apiRequest(settings, method, path, { token, body } = {}) {
  const headers = token ? { ...jsonHeaders, Authorization: `Bearer ${token}` } : jsonHeaders;
  let response;
  try {
    response = await request(`${settings.apiUrl}/api/v1${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirects: settings.provider === 'dev',
    });
  } catch {
    const hint = settings.provider === 'dev' ? ' Start the tunnel: ./install.sh tunnel --background' : '';
    throw new TokenError(`cannot reach the Subspace API at ${settings.apiUrl}.${hint}`);
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw new TokenError(`the Subspace API answered HTTP ${response.statusCode} for ${path}.`);
  }
  try {
    return await json(response);
  } catch {
    throw new TokenError(`Could not read the Subspace API response for ${path}.`);
  }
}

function windowsAcl(path, action) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = "$ErrorActionPreference = 'Stop'; $p = $env:SUBSPACE_PRIVATE_PATH; " +
    '$acl = Get-Acl -LiteralPath $p; ' + action;
  return spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, SUBSPACE_PRIVATE_PATH: path }, stdio: 'ignore', timeout: 5000, windowsHide: true,
  }).status === 0;
}

function windowsOwnerOnly(path) {
  return windowsAcl(path, '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; ' +
    '$type = [System.Security.Principal.SecurityIdentifier]; $rules = $acl.GetAccessRules($true, $true, $type); ' +
    'if ($acl.GetOwner($type) -ne $sid -or $rules.Count -ne 1 -or ' +
    "$rules[0].AccessControlType -ne 'Allow' -or ($rules[0].IdentityReference -ne $sid " +
    "-and $rules[0].IdentityReference.Value -ne 'S-1-3-4')) { exit 1 }");
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!windows) {
    chmodSync(path, 0o700);
  } else if (!windowsAcl(path, "$acl.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;OW)', 'Access'); " +
    'Set-Acl -LiteralPath $p -AclObject $acl')) {
    throw new TokenError('Could not set owner-only access on the Subspace settings directory.');
  }
}

function atomicWrite(path, data, mode = 0o600, protect = false) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, 'wx', mode);
    try {
      if (!windows) fchmodSync(fd, mode);
      if (windows && protect && !windowsAcl(temp, "$acl.SetSecurityDescriptorSddlForm('D:P(A;;FA;;;OW)', 'Access'); " +
        'Set-Acl -LiteralPath $p -AclObject $acl')) {
        throw new TokenError('Could not set owner-only access on the Subspace settings file.');
      }
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function devSession(settings, name) {
  if (settings.apiUrl !== defaultApi) {
    const directory = join(HOME, 'dev-tokens');
    const key = createHash('sha256').update(settings.apiUrl).digest('hex').slice(0, 16);
    return { directory, file: join(directory, `${key}.json`), identity: settings.dev };
  }
  const directory = installedTarget(name);
  const summary = readEnv(join(directory, 'summary.env'));
  return { directory, file: join(directory, 'api-token.json'), identity: {
    email: settingValue(summary.SUBSPACE_ADMIN_EMAIL) ?? 'developer@example.com',
    organisation: settingValue(summary.SUBSPACE_ORGANISATION) ?? 'local',
  } };
}

async function devToken(settings, name) {
  const { directory, file, identity } = devSession(settings, name);
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved?.expires - Date.now() / 1000 > 600 && typeof saved.token === 'string' && saved.token) return saved.token;
  } catch {
    // Mint again if the cache cannot be read.
  }
  const minted = await apiRequest(settings, 'POST', '/auth/dev/token', { body: identity });
  if (typeof minted?.accessToken !== 'string' || !minted.accessToken) {
    throw new TokenError('The Subspace API did not return a development access token.');
  }
  if (settings.apiUrl !== defaultApi) privateDirectory(directory);
  atomicWrite(file, JSON.stringify({
    token: minted.accessToken, expires: Date.now() / 1000 + Number(minted.expiresIn ?? 3600),
  }));
  return minted.accessToken;
}

function browserUrl(settings, redirectUri, verifier, state) {
  const query = new URLSearchParams({
    client_id: settings.workos.clientId, redirect_uri: redirectUri, response_type: 'code', provider: 'authkit',
    state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  return `${settings.workos.apiUrl}/user_management/authorize?${query}`;
}

async function browserCode(settings, verifier) {
  const state = randomBytes(32).toString('base64url');
  let finish;
  const code = new Promise(fulfil => { finish = fulfil; });
  const server = createServer((incoming, response) => {
    const url = new URL(incoming.url, 'http://127.0.0.1');
    const states = url.searchParams.getAll('state');
    const codes = url.searchParams.getAll('code');
    const reply = (status, message) => {
      response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      response.end(message);
    };
    if (incoming.method !== 'GET' || url.pathname !== '/callback') return reply(404, 'Unknown callback path.');
    if (states.length !== 1 || states[0] !== state) return reply(400, 'Invalid sign-in state.');
    if (url.searchParams.has('error')) {
      reply(400, 'Sign-in was refused. Return to your terminal.');
      finish('');
    } else if (codes.length === 1 && codes[0]) {
      reply(200, 'Return to your terminal to finish signing in.');
      finish(codes[0]);
    } else {
      reply(400, 'Missing authorisation code.');
    }
  });
  let timer;
  try {
    server.listen(settings.workos.redirectPort, '127.0.0.1');
    await once(server, 'listening');
    const url = browserUrl(settings, `http://127.0.0.1:${server.address().port}/callback`, verifier, state);
    const [command, ...args] = windows ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
      : [process.platform === 'darwin' ? 'open' : 'xdg-open'];
    try {
      await runFile(command, [...args, url], { timeout: 15_000, windowsHide: true });
    } catch {
      throw new TokenError('Could not open a browser for WorkOS sign-in.');
    }
    const result = await Promise.race([code, new Promise(fulfil => { timer = setTimeout(fulfil, 180_000); })]);
    if (result === undefined) throw new TokenError('WorkOS sign-in timed out.');
    if (!result) throw new TokenError('WorkOS sign-in was refused.');
    return result;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

async function authenticate(settings, grant, previous) {
  let reply;
  try {
    const response = await request(`${settings.workos.apiUrl}/user_management/authenticate`, {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ client_id: settings.workos.clientId, ...grant }),
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy();
      throw new TokenError(`WorkOS authentication returned HTTP ${response.statusCode}.`);
    }
    reply = await json(response, 1024 * 1024);
  } catch (error) {
    if (error instanceof TokenError) throw error;
    throw new TokenError('Could not read the WorkOS authentication response.');
  }
  let claims;
  const { access_token, refresh_token } = reply ?? {};
  try {
    claims = jwtClaims(access_token);
  } catch {
    // Report invalid token contents with the rest of the session validation.
  }
  const { exp: expires, sub: subject, org_id: organisation } = claims ?? {};
  if (!Number.isInteger(expires) || expires <= Date.now() / 1000
      || ![refresh_token, subject, organisation].every(value => typeof value === 'string' && value)) {
    throw new TokenError('WorkOS did not return a usable session for a Subspace organisation.');
  }
  if (previous && (previous.subject !== subject || previous.organisation !== organisation)) {
    throw new TokenError('WorkOS returned a different account or organisation.');
  }
  return { access_token, refresh_token, expires, subject, organisation };
}

function removeEmptyLock(path) {
  try {
    rmdirSync(path);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

// Publish a nonempty lock directory by renaming it in one step. A dead owner's marker can be
// removed by any waiter without removing a new owner's nonempty directory.
async function withLock(path, purpose, operation) {
  const marker = `${process.pid}-${randomUUID()}`;
  const candidate = `${path}.${marker}`;
  mkdirSync(candidate, { mode: 0o700 });
  try {
    writeFileSync(join(candidate, marker), '', { mode: 0o600 });
    const deadline = performance.now() + 25_000;
    while (true) {
      try {
        renameSync(candidate, path);
        break;
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      }
      for (const { name } of directoryEntries(path)) {
        const pid = Number(name.split('-')[0]);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH') rmSync(join(path, name), { force: true });
        }
      }
      removeEmptyLock(path);
      if (performance.now() >= deadline) throw new TokenError(`Timed out waiting for ${purpose}.`);
      await delay(50);
    }
    try {
      return await operation();
    } finally {
      rmSync(join(path, marker), { force: true });
      removeEmptyLock(path);
    }
  } finally {
    rmSync(candidate, { force: true, recursive: true });
  }
}

class SessionStore {
  constructor(settings) {
    this.directory = join(HOME, 'workos');
    // Match the Python session key so an upgrade can reuse an existing session.
    const account = [realpathSync(HOME), settings.apiUrl, settings.workos.apiUrl, settings.workos.clientId];
    const pythonString = value => JSON.stringify(value).replace(/[\x7f-\uffff]/g,
      char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
    this.key = createHash('sha256').update(`[${account.map(pythonString).join(', ')}]`).digest('hex');
    this.file = join(this.directory, `${this.key}.json`);
  }
  keychain(command, options = [], data) {
    if (process.platform !== 'darwin') return undefined;
    const args = [command, '-a', this.key, '-s', 'subspace.local-agent.workos', ...options];
    if (data) args.push('-X', Buffer.from(data).toString('hex'));
    args.push('login.keychain');
    // Feed the password over stdin so it cannot appear in process arguments.
    return spawnSync('/usr/bin/security', data ? ['-i'] : args, {
      input: data ? `${args.join(' ')}\n` : undefined, encoding: 'utf8', timeout: 3000,
    });
  }
  read() {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const item = this.keychain('find-generic-password', ['-w']);
    return item?.status === 0 ? JSON.parse(item.stdout) : null;
  }
  save(session) {
    const data = JSON.stringify(session);
    const item = this.keychain('add-generic-password', ['-U'], data);
    if (item?.status === 0) {
      const saved = this.keychain('find-generic-password', ['-w']);
      if (saved?.status === 0 && saved.stdout.replace(/\n+$/, '') === data) {
        rmSync(this.file, { force: true });
        return;
      }
    }
    atomicWrite(this.file, data);
  }
  clear() {
    const item = this.keychain('delete-generic-password');
    if (process.platform === 'darwin' && ![0, 44].includes(item?.status)) {
      // Hide any older Keychain item even if the Keychain is unavailable.
      atomicWrite(this.file, 'null');
      if (isFile('/usr/bin/security')) {
        throw new TokenError('Local session cleared. Unlock the login Keychain and retry --logout to clear it there.');
      }
    } else {
      rmSync(this.file, { force: true });
    }
  }
}

function withWorkosSession(settings, operation) {
  const directory = join(HOME, 'workos');
  privateDirectory(directory);
  const store = new SessionStore(settings);
  return withLock(join(directory, `${store.key}.lock.d`), 'the WorkOS session', () => operation(store));
}

function quoteArg(value) {
  if (/^[\w./:@-]+$/.test(value)) return value;
  return windows ? `"${value.replaceAll('"', '""')}"` : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function signInHint(settings) {
  if (settings.provider === 'pairing') return pairingHint();
  if (settings.provider === 'entra') return `Run ${entraLogin(settings.entra)}.`;
  if (settings.provider === 'dev') return 'Development sign-in needs no login.';
  const { apiUrl, signIn } = signInOptions.get(settings) ?? {};
  const config = settings.configFile ? ` --config ${quoteArg(settings.configFile)}` : '';
  const address = apiUrl ? ` --api-url ${quoteArg(apiUrl)}` : '';
  const method = signIn ? ` --sign-in ${signIn}` : '';
  return `WorkOS session unavailable. Run node ${quoteArg(scriptPath)}${config}${address}${method} --login.`;
}

async function workosToken(settings) {
  try {
    return await withWorkosSession(settings, async store => {
      const session = store.read();
      if (typeof session?.access_token !== 'string' || !session.access_token) throw new TokenError('No WorkOS session.');
      if (session.expires - Date.now() / 1000 > 60) return session.access_token;
      const rotated = await authenticate(settings, {
        grant_type: 'refresh_token', refresh_token: session.refresh_token, organization_id: session.organisation,
      }, session);
      store.save(rotated);
      return rotated.access_token;
    });
  } catch {
    throw new TokenError(signInHint(settings));
  }
}

async function workosLogin(settings) {
  const verifier = randomBytes(32).toString('base64url');
  const code = await browserCode(settings, verifier);
  return withWorkosSession(settings, async store => {
    const session = await authenticate(settings, { grant_type: 'authorization_code', code, code_verifier: verifier });
    store.save(session);
    return session.access_token;
  });
}

const tokenMethods = { pairing: pairingToken, workos: workosToken, entra: entraToken, dev: devToken };

export async function accessToken(settings, { target } = {}) {
  if (!Object.hasOwn(tokenMethods, settings.provider)) throw new TokenError('Unknown Subspace sign-in method.');
  return tokenMethods[settings.provider](settings, target);
}
function oneLine(error) {
  return String(error.message).replace(/\s*\r?\n\s*/g, ' ');
}

async function writeMessage(reply) {
  if (!process.stdout.write(`${JSON.stringify(reply)}\n`)) await once(process.stdout, 'drain');
}

function mcpForwarder(settings, target) {
  let sessionId;
  return async (message, line) => {
    const token = await accessToken(settings, { target });
    let response;
    try {
      response = await request(settings.mcpUrl, {
        method: 'POST', body: line, headers: {
          ...jsonHeaders, Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`,
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
      });
      if (response.statusCode === 202) {
        response.resume();
        return;
      }
      if (response.statusCode !== 200) {
        response.destroy();
        const hint = response.statusCode === 401 && settings.provider === 'pairing' ? ` ${pairingHint()}` : '';
        throw new TokenError(`Subspace MCP endpoint returned HTTP ${response.statusCode}.${hint}`);
      }
      if (message.method === 'initialize') sessionId = response.headers['mcp-session-id'] ?? sessionId;
      if (response.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
        const reply = await json(response);
        if (reply !== null) await writeMessage(reply);
        return;
      }
      let data = [];
      for await (const field of createInterface({ input: response, crlfDelay: Infinity })) {
        if (field.startsWith('data:')) data.push(field.slice(5).replace(/^ /, ''));
        if (field === '' && data.length) {
          await writeMessage(JSON.parse(data.join('\n')));
          data = [];
        }
      }
      if (data.length) await writeMessage(JSON.parse(data.join('\n')));
    } catch (error) {
      throw error instanceof TokenError ? error : new TokenError(routeFailure);
    } finally {
      response?.destroy();
    }
  };
}

function localMcp(message) {
  switch (message.method) {
    case 'initialize': return {
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'subspace', version: '0.0.0' }, instructions: notSetUp,
    };
    case 'tools/list': return { tools: [] };
    case 'ping': return {};
    default: throw new TokenError(notSetUp);
  }
}

async function mcpStdio(settings, target, settingsError) {
  const forward = settings && mcpForwarder(settings, target);
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
    const hasId = Object.hasOwn(message, 'id');
    try {
      if (settingsError) throw settingsError;
      if (forward) await forward(message, line);
      else if (hasId) await writeMessage({ jsonrpc: '2.0', id: message.id, result: localMcp(message) });
    } catch (error) {
      if (hasId) await writeMessage({ jsonrpc: '2.0', id: message.id, error: {
        code: -32000, message: error instanceof TokenError ? oneLine(error) : routeFailure,
      } });
    }
  }
}

function description(settings) {
  return { api_url: settings.apiUrl, mcp_url: settings.mcpUrl, sign_in: settings.provider };
}

function setupValues(settings, replace) {
  const saved = readSettings(settingsPath);
  const oldApi = getSetting(saved, 'api_url', false);
  const same = sameOrigin(oldApi, settings.apiUrl);
  if (oldApi && !same && !replace) {
    throw new TokenError('agent.json names another Subspace API. Pass --replace to change it.');
  }
  const profile = signInOptions.get(settings)?.discoveredProfile;
  return { ...(same ? saved : {}), api_url: settings.apiUrl, identity_provider: settings.provider,
    ...(profile ? { paired_profile: profile } : {}) };
}

async function setup(settings, target, replace) {
  setupValues(settings, replace);
  let token;
  try {
    token = await accessToken(settings, { target });
  } catch (error) {
    if (settings.provider !== 'workos' || !(error instanceof TokenError)) throw error;
    token = await workosLogin(settings);
  }
  const { displayName, email } = await apiRequest(settings, 'GET', '/me', { token });
  if (typeof displayName !== 'string' || typeof email !== 'string') {
    throw new TokenError('The Subspace API did not return an account name and email.');
  }
  const bin = join(HOME, 'bin');
  mkdirSync(bin, { recursive: true });
  const source = dirname(scriptPath);
  const copies = realpathSync(bin) === realpathSync(source) ? [] : ['subspace_token.mjs', 'subspace_irc.mjs']
    .map(name => [name, readFileSync(join(source, name))]);
  await withLock(join(HOME, 'setup.lock.d'), 'Subspace setup', () => {
    const values = setupValues(settings, replace);
    atomicWrite(settingsPath, `${JSON.stringify(values, null, 2)}\n`, 0o600, true);
    for (const [name, contents] of copies) atomicWrite(join(bin, name), contents, 0o755);
    for (const name of ['subspace_token.py', 'subspace_irc.py']) rmSync(join(bin, name), { force: true });
  });
  console.log(JSON.stringify({ ...description(settings), account: { displayName, email },
    helper: join(bin, 'subspace_token.mjs'), settings: settingsPath }));
}

async function sessionCommand(settings, target, login) {
  switch (settings.provider) {
    case 'workos':
      if (login) {
        await workosLogin(settings);
        return 'Signed in to WorkOS.';
      }
      await withWorkosSession(settings, store => store.clear());
      return 'Signed out.';
    case 'entra': return login ? entraLogin(settings.entra) : 'Run az logout to sign out of the Azure CLI.';
    case 'dev':
      if (login) return signInHint(settings);
      rmSync(devSession(settings, target).file, { force: true });
      return 'Cleared the development token cache.';
    case 'pairing':
      throw new TokenError(login ? `This deployment uses device pairing. ${pairingHint()}`
        : 'Remove or revoke this device using Subspace Desktop or your fleet administrator.');
  }
}
const modes = ['header', 'me', 'login', 'logout', 'mcp-stdio', 'describe', 'setup'];
const stringOptions = ['config', 'api-url', 'sign-in', 'target', 'mcp-endpoint'];

async function main() {
  const { values } = parseArgs({ options: {
    ...Object.fromEntries(stringOptions.map(name => [name, { type: 'string' }])),
    ...Object.fromEntries([...modes, 'help', 'replace'].map(name => [name, { type: 'boolean' }])),
  } });
  if (values.help) {
    console.log('Usage: node subspace_token.mjs [--config FILE | --api-url URL] [--sign-in METHOD] [--target NAME]\n' +
      '       [--header | --me | --login | --logout | --mcp-stdio | --setup [--replace]]');
    return;
  }
  const selected = modes.filter(name => values[name]);
  if (selected.length > 1) throw new TokenError('Choose only one mode.');
  const mode = selected[0];
  const configFile = settingValue(values.config);
  const apiUrl = settingValue(values['api-url']);
  const signIn = settingValue(values['sign-in']);
  const target = settingValue(values.target);
  const endpoint = settingValue(values['mcp-endpoint']);
  if (configFile && apiUrl) throw new TokenError('--config and --api-url cannot be used together.');
  if (values.replace && mode !== 'setup') throw new TokenError('--replace requires --setup.');
  if (mode === 'setup') {
    if (configFile) throw new TokenError('--setup and --config cannot be used together.');
    if (!apiUrl && !getSetting(readSettings(settingsPath), 'api_url', true)) {
      throw new TokenError('Pass --api-url with your Subspace API address.');
    }
  }
  const bridge = mode === 'mcp-stdio';
  let input;
  let settingsError;
  if (!bridge || configFile || apiUrl || isConfigured()) {
    try {
      input = settingsInput({ configFile, apiUrl, signIn });
    } catch (error) {
      if (!bridge) throw error;
      settingsError = error;
    }
  }
  if (!settingsError && endpoint && (bridge || mode === 'header')
      && !matchesEndpoint(endpoint, input?.address ?? defaultApi)) {
    throw new TokenError(configFile ? `The Subspace MCP URL is not the one in ${configFile}.`
      : 'The Subspace MCP URL changed. Run the local skills installer again.');
  }
  if (bridge) {
    const settings = input && await resolveSettings(input).catch(error => { settingsError = error; });
    return mcpStdio(settings, target, settingsError);
  }
  const settings = await resolveSettings(input);
  if (mode === 'describe') {
    console.log(JSON.stringify({ ...description(settings), hosted: settings.provider !== 'dev' }));
    return;
  }
  if (mode === 'setup') return setup(settings, target, values.replace);
  if (mode === 'login' || mode === 'logout') {
    console.log(await sessionCommand(settings, target, mode === 'login'));
    return;
  }
  if (settings.provider === 'pairing' && mode !== 'me') {
    throw new TokenError('Use --mcp-stdio with paired sign-in. Each request needs a fresh device signature.');
  }
  const token = await accessToken(settings, { target });
  if (mode === 'header') {
    console.log(JSON.stringify({ Authorization: `Bearer ${token}` }));
  } else if (mode === 'me') {
    const { displayName, email } = await apiRequest(settings, 'GET', '/me', { token });
    console.log(`${displayName} <${email}>`);
  } else {
    console.log(token);
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === scriptPath) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof TokenError || error.code?.startsWith('ERR_PARSE_ARGS')
      ? oneLine(error) : 'could not access the local sign-in listener or session store.';
    console.error(`subspace: ${message}`);
    process.exitCode = 1;
  }
}
