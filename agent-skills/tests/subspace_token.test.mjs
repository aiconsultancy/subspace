import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, verify, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const moduleUrl = new URL('../bin/subspace_token.mjs', import.meta.url);
const script = fileURLToPath(moduleUrl);
const windows = process.platform === 'win32';
const account = { displayName: 'Example Person', email: 'developer@example.com' };
const tenant = '00000000-0000-0000-0000-000000000000';
const scope = 'api://00000000-0000-0000-0000-000000000000/API.Access';
const entra = { kind: 'entra', clientId: tenant, tenantId: tenant, scope };
const workos = { kind: 'workos', clientId: 'client_EXAMPLE', apiHostname: null };
const dev = { kind: 'dev' };
const rpc = (id, method = 'tools/list', params) => ({ jsonrpc: '2.0', id, method, params });
const lines = (...messages) => messages.map(message => JSON.stringify(message)).join('\n') + '\n';
const readLines = value => value.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const now = () => Math.floor(Date.now() / 1000);
const missing = '$' + '{user_config.value}';

function jwt(expires, claims = {}) {
  const values = { exp: expires, sub: 'user_EXAMPLE', org_id: 'org_EXAMPLE', ...claims };
  return 'fixture.' + Buffer.from(JSON.stringify(values)).toString('base64url') + '.fixture';
}

function writeJson(file, value, mode = 0o600) {
  writeFileSync(file, JSON.stringify(value), { mode });
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function mode(path, expected) {
  if (!windows) assert.equal(statSync(path).mode & 0o777, expected);
}

// Replace only the OS integrations. WorkOS and browser callbacks still use real loopback HTTP.
const preload = 'data:text/javascript;base64,' + Buffer.from('await (' + async function () {
  const { default: child } = await import('node:child_process');
  const { EventEmitter } = await import('node:events');
  const { existsSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const { default: http } = await import('node:http');
  const { default: https } = await import('node:https');
  const { FIXTURE_HOME: home, FIXTURE_KEYCHAIN: keychain, FIXTURE_BROWSER: browser } = process.env;
  const { spawn, spawnSync } = child;
  if (keychain) Object.defineProperty(process, 'platform', { value: 'darwin' });
  if (process.env.FIXTURE_TUNNEL) {
    const request = http.request;
    http.request = (url, options, callback) => {
      const actual = url.origin === 'http://127.0.0.1:3000' ? new URL(url.pathname, process.env.FIXTURE_TUNNEL) : url;
      return request(actual, options, callback);
    };
  }
  if (process.env.FIXTURE_DROPPED_MCP) {
    let remainingFailures = 1;
    https.request = (url, options, callback) => {
      if (url.pathname === '/mcp' && remainingFailures-- > 0) {
        const request = new EventEmitter();
        request.end = () => queueMicrotask(() => request.emit('error', new Error('Socket closed')));
        return request;
      }
      return http.request(new URL(url.pathname, process.env.FIXTURE_DROPPED_MCP), { ...options, agent: false }, callback);
    };
  }
  child.spawnSync = (file, args, options) => {
    if (file !== '/usr/bin/security') return spawnSync(file, args, options);
    const item = home + '/fixture-keychain';
    if (!keychain) return { status: 44, stdout: '' };
    if (args[0] === '-i' && keychain !== 'fallback') {
      const hex = / -X ([a-f0-9]+) login\.keychain\n$/.exec(options.input)[1];
      writeFileSync(item, Buffer.from(hex, 'hex'));
      return { status: 0 };
    }
    if (args[0] === 'find-generic-password' && existsSync(item)) {
      return { status: 0, stdout: readFileSync(item, 'utf8') + '\n' };
    }
    if (args[0] === 'delete-generic-password' && existsSync(item)) {
      rmSync(item);
      return { status: 0 };
    }
    return { status: 44, stdout: '' };
  };
  child.spawn = (file, args, options) => {
    if (!['open', 'xdg-open', 'rundll32.exe'].includes(file)) return spawn(file, args, options);
    const opener = new EventEmitter();
    opener.unref = () => writeFileSync(home + '/browser-options', JSON.stringify(options));
    writeFileSync(home + '/browser-url', args.at(-1));
    if (!browser) {
      queueMicrotask(() => opener.emit('error', new Error('Unexpected browser launch')));
      return opener;
    }
    // A browser can stay in the foreground. This opener never emits an exit event.
    queueMicrotask(() => opener.emit('spawn'));
    const url = new URL(args.at(-1));
    const redirect = new URL(url.searchParams.get('redirect_uri'));
    const state = url.searchParams.get('state');
    const results = [];
    const send = async (path, params) => {
      const response = await fetch(new URL(path + '?' + new URLSearchParams(params), redirect));
      results.push({ status: response.status, text: await response.text(),
        cache: response.headers.get('cache-control'), referrer: response.headers.get('referrer-policy') });
    };
    (async () => {
      await send('/wrong', { state, code: 'fixture-code' });
      await send('/callback', { state: 'wrong', code: 'fixture-code' });
      await send('/callback', [['state', state], ['state', state], ['code', 'fixture-code']]);
      await send('/callback', { state });
      await send('/callback', browser === 'refuse' ? { state, error: 'refused' } : { state, code: 'fixture-code' });
      writeFileSync(home + '/callback-results', JSON.stringify(results));
    })().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
    return opener;
  };
  syncBuiltinESMExports();
}.toString() + ')()').toString('base64');

function fixture(t) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'subspace-token-')));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  const configRoot = process.platform === 'darwin' ? join(path, 'Library', 'Application Support') : join(path, 'config');
  mkdirSync(configRoot, { recursive: true });
  const clean = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(SUBSPACE_|FIXTURE_|NODE_OPTIONS$)/i.test(name)));
  const env = {
    ...clean, HOME: path, USERPROFILE: path, APPDATA: configRoot, XDG_CONFIG_HOME: configRoot,
    SUBSPACE_HOME: path, FIXTURE_HOME: path,
  };
  return { path, configRoot, env, config: values => writeJson(join(path, 'agent.json'), values) };
}

async function child(f, args, { input = '', env = {}, cwd } = {}) {
  const helper = spawn(process.execPath, ['--import', preload, ...args], {
    env: { ...f.env, ...env }, cwd, timeout: 10_000,
  });
  const stdout = [];
  const stderr = [];
  helper.stdout.on('data', chunk => stdout.push(chunk));
  helper.stderr.on('data', chunk => stderr.push(chunk));
  helper.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error; });
  helper.stdin.end(input);
  const [code, signal] = await once(helper, 'close');
  assert.equal(signal, null);
  return { code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
}

function run(f, args = [], options = {}) {
  return child(f, [options.script ?? script, ...args], options);
}

function moduleRun(f, code, options) {
  return child(f, ['--input-type=module', '-e', 'import * as helper from ' + JSON.stringify(moduleUrl.href) + ';\n' + code], options);
}

function success(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout.trim();
}

function failure(result, message) {
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trimEnd().split('\n').length, 1);
  assert.match(result.stderr, message);
}

async function listen(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const entry = {
      path: req.url, body: raw && JSON.parse(raw), raw, auth: req.headers.authorization,
      accept: req.headers.accept, type: req.headers['content-type'], method: req.method,
      sessionId: req.headers['mcp-session-id'],
    };
    requests.push(entry);
    const send = (payload, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (handler(entry, send, res)) return;
    if (entry.path === '/api/v1/me') send(account);
    else if (entry.path === '/api/v1/auth/dev/token') send({ accessToken: 'fixture-dev', expiresIn: 3600 });
    else if (entry.path === '/mcp') send({ jsonrpc: '2.0', id: entry.body.id, result: {} });
    else send({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return { requests, server, url: 'http://127.0.0.1:' + server.address().port };
}

function api(t, providers, { pairing = false, handler = () => false } = {}) {
  return listen(t, (entry, send, res) => {
    if (entry.path === '/config.json' && providers) {
      send({ version: 1, providers, pairing });
      return true;
    }
    return handler(entry, send, res);
  });
}

function fakeAz(f, { signedOut = false, expires = now() + 1800 } = {}) {
  const dir = join(f.path, 'azure cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, windows ? 'az.cmd' : 'az');
  const log = join(f.path, 'az-args');
  const token = jwt(expires);
  const shell = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FIXTURE_HOME/az-args"\n' +
    (signedOut ? 'printf "%s\\n" "private cli diagnostic AADSTS50076" >&2\nexit 1\n' : 'printf "%s\\n" "' + token + '"\n');
  const cmd = '@echo off\r\necho %*>>"%FIXTURE_HOME%\\az-args"\r\n' +
    (signedOut ? 'echo private cli diagnostic AADSTS50076 1>&2\r\nexit /b 1\r\n' : 'echo ' + token + '\r\n');
  writeFileSync(file, windows ? cmd : shell, { mode: 0o755 });
  return { dir, log, token };
}

function workosFixture(t, behaviour = {}) {
  return listen(t, (entry, send) => {
    if (entry.path !== '/user_management/authenticate') return false;
    if (behaviour.reject) send({ error: 'fixture refusal' }, 400);
    else if (entry.body.grant_type === 'authorization_code') {
      send({ access_token: jwt(now() + (behaviour.short ? 60 : 600)), refresh_token: 'fixture-first' });
    } else if (entry.body.refresh_token === 'fixture-first') {
      send({ access_token: jwt(now() + 600, behaviour.claims), refresh_token: 'fixture-rotated' });
    } else send({}, 400);
    return true;
  });
}

function workosConfig(url, authority) {
  return { identity_provider: 'workos', api_url: url, workos_client_id: workos.clientId, workos_api_url: authority };
}

function workosFile(f, url, authority) {
  const key = createHash('sha256').update('[' + [f.path, url, authority, workos.clientId]
    .map(value => JSON.stringify(value)).join(', ') + ']').digest('hex');
  return join(f.path, 'workos', key + '.json');
}

const load = 'console.log(JSON.stringify(await helper.loadSettings()));';

test('settings default to the installed development API and accept environment overrides', async t => {
  const f = fixture(t);
  const base = await api(t, null);
  const other = await api(t, [{ ...workos, clientId: 'client_OTHER' }]);
  assert.deepEqual(JSON.parse(success(await moduleRun(f, load))), {
    apiUrl: 'http://127.0.0.1:3000', mcpUrl: 'http://127.0.0.1:3000/mcp', provider: 'dev',
    configFile: null, requested: {}, dev: { email: 'developer@example.com', organisation: 'local' },
  });
  f.config({ ...workosConfig(base.url + '/api/', base.url + '/'), workos_redirect_port: 8787 });
  const settings = JSON.parse(success(await moduleRun(f, load)));
  assert.equal(settings.apiUrl, base.url);
  assert.deepEqual(settings.workos, { clientId: workos.clientId, apiUrl: base.url, redirectPort: 8787 });
  assert.equal(base.requests.length, 0);
  const overridden = JSON.parse(success(await moduleRun(f, load, { env: {
    SUBSPACE_API_URL: other.url + '/', SUBSPACE_WORKOS_API_URL: '', SUBSPACE_WORKOS_REDIRECT_PORT: '0',
  } })));
  assert.equal(overridden.apiUrl, other.url);
  assert.deepEqual(overridden.workos, { clientId: 'client_OTHER', apiUrl: 'https://api.workos.com', redirectPort: 0 });
  assert.equal(other.requests.length, 1);
  failure(await run(f, ['--describe'], { env: { SUBSPACE_API_URL: 'http://api.example.com' } }), /api_url must be/);
});

test('named settings bind the host and session, and both endpoint pins retain their errors', async t => {
  const f = fixture(t);
  const base = await api(t, [workos]);
  const authority = await workosFixture(t);
  const settings = join(f.path, 'deployment.json');
  writeJson(settings, workosConfig(base.url, authority.url));
  f.config(workosConfig('https://other.example.com', authority.url));
  f.env.SUBSPACE_API_URL = 'https://elsewhere.example.com';
  failure(await run(f, ['--config', join(f.path, 'missing.json'), '--describe']), /Cannot find/);
  const args = ['--config', settings];
  failure(await run(f, [...args, '--header', '--mcp-endpoint', 'https://other.example.com/mcp']), /MCP URL is not the one in .*deployment.json/);
  failure(await run(f, ['--header', '--mcp-endpoint', 'https://other.example.com/mcp']), /MCP URL changed/);
  failure(await run(f, [...args, '--header', '--mcp-endpoint', base.url + '/mcp']), /--config .*deployment.json.* --login/);
  const [reply] = readLines(success(await run(f, [...args, '--mcp-stdio'], { input: lines(rpc(1)) })));
  assert.match(reply.error.message, /--config .*deployment.json.* --login/);
  assert.equal(success(await run(f, [...args, '--login'], { env: { FIXTURE_BROWSER: 'open' } })), 'Signed in to WorkOS.');
  assert.match(success(await run(f, [...args, '--header'])), /Bearer fixture\./);
  assert.equal(base.requests.length, 0);
  failure(await run(f, [...args, '--api-url', base.url, '--describe']), /cannot be used together/);
});

test('MCP registration pins accept a canonical endpoint and reject suffixes', async t => {
  const f = fixture(t);
  const args = ['--api-url', 'https://api.example.com', '--sign-in', 'dev', '--mcp-stdio', '--mcp-endpoint'];
  assert.equal(success(await run(f, [...args, 'https://api.example.com:443/mcp'])), '');
  for (const suffix of ['/', '?', '?query=1', '#', '#fragment']) {
    failure(await run(f, [...args, 'https://api.example.com/mcp' + suffix]), /MCP URL changed/);
  }
});

test('WorkOS PKCE validates the callback, then two processes rotate once and forward to MCP', async t => {
  const f = fixture(t);
  const base = await api(t, [workos]);
  const behaviour = { short: true };
  const authority = await workosFixture(t, behaviour);
  f.config(workosConfig(base.url, authority.url));
  failure(await run(f, ['--login']), /Could not open a browser for WorkOS sign-in/);
  assert.equal(success(await run(f, ['--login'], { env: { FIXTURE_BROWSER: 'open' } })), 'Signed in to WorkOS.');
  assert.deepEqual(readJson(join(f.path, 'browser-options')), { detached: true, stdio: 'ignore', windowsHide: true });
  const url = new URL(readFileSync(join(f.path, 'browser-url'), 'utf8'));
  const exchange = authority.requests[0];
  const verifier = exchange.body.code_verifier;
  assert.ok(verifier.length >= 43);
  assert.equal(url.origin + url.pathname, authority.url + '/user_management/authorize');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: workos.clientId, redirect_uri: url.searchParams.get('redirect_uri'),
    response_type: 'code', provider: 'authkit', state: url.searchParams.get('state'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  assert.match(url.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const callbacks = readJson(join(f.path, 'callback-results'));
  assert.deepEqual(callbacks.map(result => result.status), [404, 400, 400, 400, 200]);
  for (const result of callbacks) {
    assert.doesNotMatch(result.text, /fixture-code/);
    assert.equal(result.cache, 'no-store');
    assert.equal(result.referrer, 'no-referrer');
  }
  assert.deepEqual(exchange.body, {
    client_id: workos.clientId, grant_type: 'authorization_code', code: 'fixture-code', code_verifier: verifier,
  });
  assert.equal(exchange.auth, undefined);
  const file = workosFile(f, base.url, authority.url);
  const initial = readJson(file);
  const [a, b] = await Promise.all([run(f), run(f)]).then(results => results.map(success));
  assert.equal(a, b);
  assert.notEqual(a, initial.access_token);
  assert.equal(authority.requests.length, 2);
  assert.deepEqual(authority.requests[1].body, {
    client_id: workos.clientId, grant_type: 'refresh_token', refresh_token: 'fixture-first', organization_id: 'org_EXAMPLE',
  });
  assert.equal(readJson(file).refresh_token, 'fixture-rotated');
  assert.deepEqual(readLines(success(await run(f, ['--mcp-stdio'], { input: lines(rpc(1)) }))),
    [{ jsonrpc: '2.0', id: 1, result: {} }]);
  assert.equal(base.requests[0].auth, 'Bearer ' + a);
  assert.deepEqual(base.requests[0].body, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(success(await run(f, ['--me'])), 'Example Person <developer@example.com>');
  assert.equal(base.requests[1].auth, 'Bearer ' + a);
  writeJson(file, { ...initial, expires: now() - 1 });
  behaviour.reject = true;
  failure(await run(f, ['--header']), /^subspace: WorkOS session unavailable\. Run node .*subspace_token.mjs.* --login\./);
});

test('WorkOS refuses a declined callback or refresh on a different account or organisation', async t => {
  const f = fixture(t);
  const base = await api(t, [workos]);
  const behaviour = { short: true };
  const authority = await workosFixture(t, behaviour);
  f.config(workosConfig(base.url, authority.url));
  failure(await run(f, ['--login'], { env: { FIXTURE_BROWSER: 'refuse' } }), /sign-in was refused/);
  assert.equal(authority.requests.length, 0);
  success(await run(f, ['--login'], { env: { FIXTURE_BROWSER: 'open' } }));
  const file = workosFile(f, base.url, authority.url);
  const initial = readJson(file);
  for (const claims of [{ sub: 'user_OTHER' }, { org_id: 'org_OTHER' }]) {
    behaviour.claims = claims;
    failure(await run(f), /WorkOS session unavailable/);
    assert.deepEqual(readJson(file), initial);
  }
  assert.equal(authority.requests.length, 3);
});

test('WorkOS private file is scoped, a dead process lock can be recovered, and logout forgets the session', async t => {
  const f = fixture(t);
  const base = await api(t, [workos]);
  const other = await api(t, [workos]);
  const authority = await workosFixture(t);
  f.config(workosConfig(base.url, authority.url));
  success(await run(f, ['--login'], { env: { FIXTURE_BROWSER: 'open' } }));
  const file = workosFile(f, base.url, authority.url);
  mode(join(f.path, 'workos'), 0o700);
  mode(file, 0o600);
  const dead = spawn(process.execPath, ['-e', '']);
  await once(dead, 'exit');
  const lock = file.replace(/\.json$/, '.lock.d');
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(join(lock, dead.pid + '-fixture'), '', { mode: 0o600 });
  assert.match(success(await run(f)), /^fixture\./);
  assert.equal(existsSync(lock), false);
  f.config(workosConfig(other.url, authority.url));
  failure(await run(f, ['--header']), /WorkOS session unavailable/);
  rmSync(join(f.path, 'browser-url'));
  f.config(workosConfig(base.url, authority.url));
  assert.equal(success(await run(f, ['--logout'])), 'Signed out.');
  assert.equal(existsSync(file), false);
  failure(await run(f, ['--header']), /WorkOS session unavailable/);
  assert.equal(existsSync(join(f.path, 'browser-url')), false);
});

test('WorkOS prefers the Keychain and uses a private fallback after a later write fails', async t => {
  const f = fixture(t);
  const base = await api(t, [workos]);
  const authority = await workosFixture(t, { short: true });
  f.config(workosConfig(base.url, authority.url));
  success(await run(f, ['--login'], { env: { FIXTURE_BROWSER: 'open', FIXTURE_KEYCHAIN: 'available' } }));
  assert.deepEqual(readdirSync(join(f.path, 'workos')), []);
  const item = join(f.path, 'fixture-keychain');
  assert.equal(readJson(item).refresh_token, 'fixture-first');
  const token = success(await run(f, [], { env: { FIXTURE_KEYCHAIN: 'fallback' } }));
  assert.equal(readJson(item).refresh_token, 'fixture-first');
  const file = workosFile(f, base.url, authority.url);
  assert.equal(readJson(file).refresh_token, 'fixture-rotated');
  assert.equal(readJson(file).access_token, token);
  mode(file, 0o600);
  assert.equal(success(await run(f, ['--logout'], { env: { FIXTURE_KEYCHAIN: 'available' } })), 'Signed out.');
  assert.equal(existsSync(item), false);
  assert.equal(existsSync(file), false);
});

test('loopback API requests stay direct even with Node environment proxy support enabled', async t => {
  const f = fixture(t);
  const base = await api(t, [dev]);
  const proxy = await listen(t, (_entry, send) => { send({}, 502); return true; });
  f.config({ api_url: base.url });
  const env = { NODE_USE_ENV_PROXY: '1', NODE_NO_WARNINGS: '1', HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, NO_PROXY: '',
    http_proxy: proxy.url, https_proxy: proxy.url, no_proxy: '' };
  assert.equal(success(await run(f, ['--me'], { env })), 'Example Person <developer@example.com>');
  assert.deepEqual(base.requests.map(entry => entry.path), ['/config.json', '/api/v1/auth/dev/token', '/api/v1/me']);
  assert.deepEqual(proxy.requests, []);
});

test('hosted discovery honours the environment proxy on Node versions with proxy-enabled agents', async t => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 ? major !== 22 || minor < 21 : major === 24 && minor < 5) {
    t.skip('Node does not support proxy-enabled agents');
    return;
  }
  const f = fixture(t);
  const proxy = await listen(t, () => false);
  const connections = [];
  proxy.server.on('connect', (req, socket) => {
    connections.push(req.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  const env = { https_proxy: proxy.url, HTTPS_PROXY: proxy.url, NO_PROXY: '', no_proxy: '' };
  failure(await run(f, ['--api-url', 'https://api.example.com', '--describe'], { env }), /discover sign-in settings/);
  assert.deepEqual(connections, ['api.example.com:443']);
});

test('discovery is unauthenticated, chooses in API order, and runs once per origin', async t => {
  const f = fixture(t);
  const azure = fakeAz(f);
  const base = await api(t, [entra, { ...workos, apiHostname: 'auth.example.com' }, dev]);
  const code = 'const input = { apiUrl: ' + JSON.stringify(base.url + '/api/') + ' };' +
    'console.log(JSON.stringify(await Promise.all([helper.loadSettings(input), helper.loadSettings(input)])));';
  const [first, second] = JSON.parse(success(await moduleRun(f, code, { env: { PATH: azure.dir } })));
  assert.deepEqual(first, second);
  assert.deepEqual(first.entra, { tenantId: tenant, scope });
  assert.equal(first.provider, 'entra');
  assert.deepEqual(base.requests.map(({ path, auth, method }) => ({ path, auth, method })),
    [{ path: '/config.json', auth: undefined, method: 'GET' }]);
  assert.equal(existsSync(azure.log), false);
  const env = { PATH: 'azure cli' };
  const [fallback] = JSON.parse(success(await moduleRun(f, code, { env, cwd: f.path })));
  assert.equal(fallback.provider, 'workos');
  assert.deepEqual(fallback.workos, { clientId: workos.clientId, apiUrl: 'https://auth.example.com', redirectPort: 0 });
  const onlyEntra = await api(t, [entra]);
  failure(await run(f, ['--api-url', onlyEntra.url, '--describe'], { env }), /Install the Azure CLI/);
  const onlyPairing = await api(t, [], { pairing: true });
  failure(await run(f, ['--api-url', onlyPairing.url, '--describe']), /Pair this computer in Subspace Desktop/);
  failure(await run(f, ['--api-url', onlyEntra.url, '--sign-in', 'workos', '--describe']), /does not offer workos/);
});

test('explicit API keeps matching file settings and environment overrides, and auto keeps the saved method', async t => {
  const f = fixture(t);
  const base = await api(t, [workos, dev]);
  const other = await api(t, [workos, dev]);
  f.config({ api_url: base.url, identity_provider: 'dev', dev_organisation: 'example' });
  assert.equal(JSON.parse(success(await run(f, ['--api-url', base.url + '/api', '--sign-in', 'auto', '--describe']))).sign_in, 'dev');
  assert.deepEqual(base.requests, []);
  assert.equal(JSON.parse(success(await run(f, ['--api-url', other.url, '--describe']))).sign_in, 'workos');
  assert.equal(JSON.parse(success(await run(f, ['--api-url', other.url, '--sign-in', 'dev', '--describe']))).sign_in, 'dev');
  assert.equal(other.requests.length, 1);
  const env = { SUBSPACE_IDENTITY_PROVIDER: 'dev', SUBSPACE_DEV_EMAIL: 'agent@example.com' };
  const selected = `console.log(JSON.stringify(await helper.loadSettings({ apiUrl: ${JSON.stringify(other.url)} })));`;
  const overridden = JSON.parse(success(await moduleRun(f, selected, { env })));
  assert.deepEqual(overridden.dev, { email: 'agent@example.com', organisation: 'local' });
});

test('discovery refuses redirects, large or malformed responses, and permits complete legacy settings', async t => {
  const f = fixture(t);
  const destination = await api(t, [dev]);
  const base = await listen(t, (_entry, _send, res) => {
    res.writeHead(302, { Location: destination.url + '/config.json' }).end();
    return true;
  });
  failure(await run(f, ['--api-url', base.url, '--describe']), /HTTP 302 for \/config.json/);
  assert.equal(destination.requests.length, 0);
  const large = await listen(t, (_entry, send) => { send({ version: 1, providers: [], padding: 'x'.repeat(65_536) }); return true; });
  failure(await run(f, ['--api-url', large.url, '--describe']), /too large/);
  const malformed = await listen(t, (_entry, send) => { send({ version: 2, providers: [] }); return true; });
  failure(await run(f, ['--api-url', malformed.url, '--describe']), /Cannot read.*\/config.json/);
  const legacy = await api(t, null);
  f.config({ api_url: legacy.url, identity_provider: 'workos', workos_client_id: workos.clientId });
  assert.equal(JSON.parse(success(await run(f, ['--describe']))).sign_in, 'workos');
  assert.equal(legacy.requests[0].path, '/config.json');
  f.config({ api_url: legacy.url });
  failure(await run(f, ['--describe']), /No Subspace sign-in method/);
});

test('Entra invokes az with validated arguments, caches until within five minutes and prints login commands', async t => {
  const f = fixture(t);
  const base = await api(t, [entra]);
  const azure = fakeAz(f);
  const args = ['--api-url', base.url];
  const env = { PATH: azure.dir };
  assert.equal(success(await run(f, [...args, '--login'], { env })), 'az login --tenant ' + tenant + ' --allow-no-subscriptions');
  assert.equal(success(await run(f, [...args, '--logout'], { env })), 'Run az logout to sign out of the Azure CLI.');
  assert.equal(existsSync(azure.log), false);
  const code = 'const settings = await helper.loadSettings({ apiUrl: ' + JSON.stringify(base.url) + ' });' +
    'console.log(JSON.stringify([await helper.accessToken(settings), await helper.accessToken(settings)]));';
  const expected = 'account get-access-token --tenant ' + tenant + ' --scope ' + scope + ' --query accessToken --output tsv';
  assert.deepEqual(JSON.parse(success(await moduleRun(f, code, { env }))), [azure.token, azure.token]);
  assert.deepEqual(readFileSync(azure.log, 'utf8').trim().split(/\r?\n/), [expected]);
  rmSync(azure.log);
  const expiring = fakeAz(f, { expires: now() + 290 });
  assert.deepEqual(JSON.parse(success(await moduleRun(f, code, { env }))), [expiring.token, expiring.token]);
  assert.deepEqual(readFileSync(azure.log, 'utf8').trim().split(/\r?\n/), [expected, expected]);
  assert.equal(JSON.parse(success(await run(f, [...args, '--header'], { env }))).Authorization, 'Bearer ' + expiring.token);
});

test('Entra refuses invalid settings and exposes only the Azure login fix and AADSTS code', async t => {
  const f = fixture(t);
  const base = await api(t, [entra]);
  const azure = fakeAz(f, { signedOut: true });
  const env = { PATH: azure.dir };
  const settings = { api_url: base.url, identity_provider: 'entra', entra_tenant_id: tenant, entra_scope: scope };
  f.config({ ...settings, entra_tenant_id: 'not-a-uuid' });
  failure(await run(f, [], { env }), /tenant UUID/);
  f.config({ ...settings, entra_scope: 'bad&scope' });
  failure(await run(f, [], { env }), /Microsoft Entra scope/);
  assert.equal(existsSync(azure.log), false);
  f.config(settings);
  const result = await run(f, [], { env });
  assert.equal(result.stderr, 'subspace: Azure CLI sign-in unavailable (AADSTS50076). Run az login --tenant ' +
    tenant + ' --allow-no-subscriptions.\n');
  failure(result, /AADSTS50076/);
  assert.doesNotMatch(result.stderr, /private cli diagnostic/);
  failure(await run(f, [], { env: { PATH: '' } }), /Install the Azure CLI, then run az login/);
});

function setupKit(f) {
  const dir = join(f.path, 'kit');
  mkdirSync(dir, { recursive: true });
  copyFileSync(script, join(dir, 'subspace_token.mjs'));
  copyFileSync(fileURLToPath(new URL('../bin/subspace_workos.mjs', import.meta.url)), join(dir, 'subspace_workos.mjs'));
  writeFileSync(join(dir, 'subspace_irc.mjs'), '// Fixture for the independently built IRC helper.\n');
  writeFileSync(join(dir, 'subspace_fleets.mjs'), '// Fixture for a module of the IRC helper.\n');
  return join(dir, 'subspace_token.mjs');
}

function writeVault(directory, vault) {
  const path = join(directory, 'paired-device.json');
  writeJson(path, vault);
  if (!windows) return;
  const command = "$ErrorActionPreference = 'Stop'; $p = $env:FIXTURE_VAULT; $acl = Get-Acl -LiteralPath $p; " +
    '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ' +
    '$acl.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;$sid)", "Access"); Set-Acl -LiteralPath $p -AclObject $acl';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, FIXTURE_VAULT: path }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
}

test('paired profile discovery signs every MCP request using the API origin and the saved Ed25519 certificate', async t => {
  const f = fixture(t);
  const key = join(f.path, 'device-key.pem');
  const certificate = join(f.path, 'device-certificate.pem');
  const openssl = ['openssl', '/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl'];
  if (!openssl.some(exe => spawnSync(exe, [
    'req', '-x509', '-newkey', 'ed25519', '-nodes', '-keyout', key, '-out', certificate, '-subj', '/CN=Example',
  ], { timeout: 5000 }).status === 0)) {
    t.skip('OpenSSL with Ed25519 is required to generate the test certificate');
    return;
  }
  const base = await api(t, [dev], { pairing: true });
  const profile = join(f.configRoot, 'subspace-example');
  const extra = join(f.path, 'paired-example');
  const device = JSON.stringify({ key_pem: readFileSync(key, 'utf8'), certificate: readFileSync(certificate, 'utf8') });
  const vault = { [base.url + ':device']: device };
  for (const folder of [profile, extra]) mkdirSync(folder, { recursive: true });
  writeVault(profile, vault);
  const args = ['--api-url', base.url];
  const result = await run(f, [...args, '--mcp-stdio'], { input: lines(rpc(1), rpc(2)) });
  assert.deepEqual(readLines(success(result)).map(message => message.id), [1, 2]);
  const signatures = base.requests.filter(entry => entry.path === '/mcp').map(entry => entry.auth.slice(7));
  assert.equal(signatures.length, 2);
  assert.notEqual(signatures[0], signatures[1]);
  const cert = new X509Certificate(readFileSync(certificate));
  const fingerprint = createHash('sha256').update(cert.raw).digest('hex');
  for (const signature of signatures) {
    const [header, payload, signed] = signature.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'EdDSA', typ: 'subspace-device+jwt', kid: fingerprint });
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    assert.equal(claims.iss, 'subspace-device');
    assert.equal(claims.sub, fingerprint);
    assert.equal(claims.aud, base.url);
    assert.equal(claims.exp - claims.iat, 120);
    assert.match(claims.jti, /^[0-9a-f-]{36}$/);
    assert.equal(verify(null, Buffer.from(header + '.' + payload), cert.publicKey, Buffer.from(signed, 'base64url')), true);
  }
  failure(await run(f, [...args, '--header']), /Each request needs a fresh device signature/);
  failure(await run(f, [...args, '--login']), /uses device pairing/);
  failure(await run(f, [...args, '--logout']), /Remove or revoke this device/);
  writeVault(extra, vault);
  const env = { SUBSPACE_DESKTOP_DIR: extra };
  failure(await run(f, [...args, '--describe'], { env }), /Several paired Desktop profiles.*paired_profile/);
  f.config({ api_url: base.url, identity_provider: 'pairing', paired_profile: extra });
  assert.equal(success(await run(f, ['--me'], { env })), 'Example Person <developer@example.com>');
  f.config({ api_url: 'https://other.example.com', identity_provider: 'pairing', paired_profile: extra });
  failure(await run(f, ['--me']), /Cannot read an owner-only paired device for this API/);
  rmSync(join(profile, 'paired-device.json'));
  f.config({});
  const setup = JSON.parse(success(await run(f, [...args, '--setup'], { env, script: setupKit(f) })));
  assert.equal(setup.sign_in, 'pairing');
  assert.equal(readJson(setup.settings).paired_profile, extra);
  if (!windows) {
    const insecure = join(extra, 'paired-device.json');
    rmSync(insecure);
    writeJson(insecure, vault, 0o644);
    failure(await run(f, ['--me'], { env }), /Cannot read an owner-only paired device/);
  }
});

test('installed development target retains its old token cache, summary and missing-target message', async t => {
  const f = fixture(t);
  const target = join(f.path, 'targets', 'example-fleet');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'summary.env'), 'SUBSPACE_ADMIN_EMAIL=developer@example.com\nSUBSPACE_ORGANISATION=example\n');
  writeFileSync(join(f.path, 'agents.env'), 'SUBSPACE_TARGET=example-fleet\n');
  writeJson(join(target, 'api-token.json'), { token: 'fixture-installed', expires: now() + 3600 });
  assert.equal(success(await run(f, ['--login'])), 'Development sign-in needs no login.');
  assert.equal(success(await run(f)), 'fixture-installed');
  assert.equal(JSON.parse(success(await run(f, ['--target', 'example-fleet', '--header']))).Authorization, 'Bearer fixture-installed');
  assert.equal(success(await moduleRun(f, 'console.log(helper.isConfigured());')), 'true');
  assert.equal(success(await run(f, ['--logout'])), 'Cleared the development token cache.');
  assert.equal(existsSync(join(target, 'api-token.json')), false);
  failure(await run(f, ['--target', 'missing']), /no installed fleet 'missing'.*Run the installer first/);
  assert.deepEqual(JSON.parse(success(await moduleRun(f,
    'console.log(JSON.stringify(helper.readEnv(helper.installedTarget() + "/summary.env")));'))),
  { SUBSPACE_ADMIN_EMAIL: 'developer@example.com', SUBSPACE_ORGANISATION: 'example' });
  const base = await api(t, [dev]);
  const env = { FIXTURE_TUNNEL: base.url };
  assert.equal(success(await run(f, ['--me'], { env })), 'Example Person <developer@example.com>');
  assert.equal(success(await run(f, [], { env })), 'fixture-dev');
  const [mint, me] = base.requests;
  assert.deepEqual(mint.body, { email: 'developer@example.com', organisation: 'example' });
  assert.equal(me.auth, 'Bearer fixture-dev');
  assert.equal(base.requests.length, 2);
  mode(join(target, 'api-token.json'), 0o600);
});

test('development stdio forwards JSON and SSE, drops 202 and failed notifications, and caches the token', async t => {
  const f = fixture(t);
  const base = await api(t, [dev], { handler(entry, send, res) {
    if (entry.path !== '/mcp') return false;
    if (entry.body.method === 'sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(': keepalive\r\ndata: {"jsonrpc":"2.0","method":"notice"}\r\n\r\n');
      res.end('data: {"jsonrpc":"2.0",\r\ndata: "id":2,"result":{}}\r\n\r\n');
    } else if (entry.body.method === 'accepted') res.writeHead(202).end();
    else if (entry.body.method === 'failure') send({}, 503);
    else return false;
    return true;
  } });
  f.config({ api_url: base.url + '/api/', dev_organisation: 'example', dev_email: 'agent@example.com' });
  const input = 'not-json\n[]\n' + lines(rpc(1), rpc(2, 'sse'), rpc(undefined, 'accepted'),
    rpc(undefined, 'failure'), rpc(3, 'failure'), rpc(4));
  const replies = readLines(success(await run(f, ['--mcp-stdio', '--mcp-endpoint', base.url + '/mcp'], { input })));
  assert.deepEqual(replies, [
    { jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', method: 'notice' }, { jsonrpc: '2.0', id: 2, result: {} },
    { jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'Subspace MCP endpoint returned HTTP 503.' } },
    { jsonrpc: '2.0', id: 4, result: {} },
  ]);
  assert.equal(base.requests[1].path, '/api/v1/auth/dev/token');
  assert.deepEqual(base.requests[1].body, { email: 'agent@example.com', organisation: 'example' });
  for (const entry of base.requests.slice(2)) {
    assert.equal(entry.path, '/mcp');
    assert.equal(entry.auth, 'Bearer fixture-dev');
    assert.equal(entry.accept, 'application/json, text/event-stream');
    assert.equal(entry.type, 'application/json');
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([base.url, 'agent@example.com', 'example']))
    .digest('hex').slice(0, 16);
  const cache = join(f.path, 'dev-tokens', fingerprint + '.json');
  mode(cache, 0o600);
  assert.equal(readJson(cache).token, 'fixture-dev');
  assert.equal(success(await run(f, ['--me'])), 'Example Person <developer@example.com>');
  assert.equal(base.requests.filter(entry => entry.path === '/api/v1/auth/dev/token').length, 1);
  assert.equal(success(await run(f, ['--logout'])), 'Cleared the development token cache.');
  assert.equal(existsSync(cache), false);
});

test('development sessions at another API are cached by email and organisation', async t => {
  const f = fixture(t);
  const base = await api(t, [dev], { handler(entry, send) {
    if (entry.path !== '/api/v1/auth/dev/token') return false;
    send({ accessToken: `fixture-${entry.body.email}-${entry.body.organisation}` });
    return true;
  } });
  const settings = { api_url: base.url, identity_provider: 'dev', dev_email: 'agent@example.com', dev_organisation: 'first' };
  f.config(settings);
  assert.equal(success(await run(f)), 'fixture-agent@example.com-first');
  f.config({ ...settings, dev_email: 'other@example.com' });
  assert.equal(success(await run(f)), 'fixture-other@example.com-first');
  f.config({ ...settings, dev_organisation: 'second' });
  assert.equal(success(await run(f)), 'fixture-agent@example.com-second');
  f.config(settings);
  assert.equal(success(await run(f)), 'fixture-agent@example.com-first');
  assert.equal(base.requests.length, 3);
});

test('the bridge keeps the initialised MCP session for notifications, tool listing and card answers', async t => {
  const f = fixture(t);
  const sessionId = 'example-session';
  const answer = 'subspace_answer_decision';
  const base = await api(t, [dev], { handler(entry, send, res) {
    if (entry.path !== '/mcp') return false;
    const { id, method, params } = entry.body;
    if (method === 'initialize') {
      if (params.capabilities.extensions['io.modelcontextprotocol/ui']) res.setHeader('Mcp-Session-Id', sessionId);
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'notifications/initialized') {
      res.writeHead(202).end();
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: entry.sessionId === sessionId ? [{ name: answer }] : [] } });
    } else if (params.name === answer && entry.sessionId === sessionId) {
      send({ jsonrpc: '2.0', id, result: { answered: true } });
    } else {
      send({}, 404);
    }
    return true;
  } });
  const input = lines(rpc(1, 'initialize', { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } }),
    rpc(undefined, 'notifications/initialized'), rpc(2), rpc(3, 'tools/call', { name: answer }));
  const args = ['--api-url', base.url, '--mcp-stdio'];
  const [, listed, called] = readLines(success(await run(f, args, { input })));
  assert.deepEqual(listed.result.tools, [{ name: answer }]);
  assert.deepEqual(called.result, { answered: true });
  const [nextBridge] = readLines(success(await run(f, args, { input: lines(rpc(1)) })));
  assert.deepEqual(nextBridge.result.tools, []);
  assert.deepEqual(base.requests.filter(entry => entry.path === '/mcp').map(entry => entry.sessionId),
    [undefined, sessionId, sessionId, sessionId, undefined]);
});

test('a failed MCP request is reported and never sent again', async t => {
  const f = fixture(t);
  const base = await api(t, [dev]);
  const args = ['--api-url', 'https://api.example.com', '--sign-in', 'dev', '--mcp-stdio'];
  const input = lines(rpc(1), rpc(2));
  const [failed, next] = readLines(success(await run(f, args, { input, env: { FIXTURE_DROPPED_MCP: base.url } })));
  assert.match(failed.error.message, /MCP request failed/);
  assert.deepEqual(next.result, {});
  assert.equal(base.requests.filter(entry => entry.path === '/mcp').length, 1);
});

test('unconfigured bridge lets clients initialise locally and points to the setup skill', async t => {
  const f = fixture(t);
  const input = lines(rpc(1, 'initialize', { protocolVersion: '2024-11-05' }), rpc(2, 'initialize'),
    rpc(undefined, 'notifications/initialized'), rpc(3), rpc(4, 'ping'), rpc(5, 'tools/call'));
  const instructions = 'Subspace is not set up on this computer yet. Use the subspace-setup skill: it installs a new Subspace with you, or asks for the address of the one you use, and connects this agent.';
  const init = { capabilities: { tools: {} }, serverInfo: { name: 'subspace', version: '0.0.0' }, instructions };
  // Claude Code passes an unset optional setting as an empty string; other clients may leave it unsubstituted.
  for (const unset of [missing, '']) {
    const args = ['--mcp-stdio', '--api-url', unset, '--sign-in', unset];
    const replies = readLines(success(await run(f, args, { input, env: {
      SUBSPACE_API_URL: unset, SUBSPACE_IDENTITY_PROVIDER: ' ',
    } })));
    assert.deepEqual(replies, [
      { jsonrpc: '2.0', id: 1, result: { ...init, protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, result: { ...init, protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', id: 3, result: { tools: [] } }, { jsonrpc: '2.0', id: 4, result: {} },
      { jsonrpc: '2.0', id: 5, error: { code: -32000, message: instructions } },
    ]);
  }
  assert.equal(success(await moduleRun(f, 'console.log(helper.isConfigured());')), 'false');
});

test('stdio reports and reuses a discovery failure for each request', async t => {
  const f = fixture(t);
  const base = await api(t, null);
  const [first, second] = readLines(success(await run(f, ['--mcp-stdio', '--api-url', base.url, '--mcp-endpoint', base.url + '/mcp'], {
    input: lines(rpc(1), rpc(undefined), rpc(2)),
  })));
  assert.deepEqual([first.id, second.id], [1, 2]);
  assert.equal(first.error.code, -32000);
  assert.match(first.error.message, /No Subspace sign-in method/);
  assert.deepEqual(first.error, second.error);
  assert.equal(base.requests.length, 1);
});

test('only one concurrent setup can claim an unset API when replacement is disabled', async t => {
  const f = fixture(t);
  const first = await api(t, [dev]);
  const second = await api(t, [dev]);
  const kit = setupKit(f);
  const results = await Promise.all([first, second]
    .map(({ url }) => run(f, ['--setup', '--api-url', url], { script: kit })));
  const winner = results.find(result => result.code === 0);
  const refused = results.find(result => result.code === 1);
  assert.ok(winner && refused);
  failure(refused, /agent.json names another.*--replace/);
  assert.equal(readJson(join(f.path, 'agent.json')).api_url, JSON.parse(success(winner)).api_url);
});

test('setup writes private settings, installs executable helpers and requires --replace for a different API', async t => {
  const f = fixture(t);
  const base = await api(t, [dev]);
  const other = await api(t, [dev]);
  const bin = join(f.path, 'bin');
  mkdirSync(bin);
  for (const name of ['subspace_token.py', 'subspace_irc.py']) writeFileSync(join(bin, name), 'old');
  const kit = setupKit(f);
  failure(await run(f, ['--setup'], { script: kit }), /Pass --api-url with your Subspace API address/);
  failure(await run(f, ['--setup', '--config', join(f.path, 'agent.json')], { script: kit }), /--setup and --config/);
  const first = JSON.parse(success(await run(f, ['--setup', '--api-url', base.url], { script: kit })));
  assert.deepEqual(first, { api_url: base.url, mcp_url: base.url + '/mcp', sign_in: 'dev', account,
    helper: join(bin, 'subspace_token.mjs'), settings: join(f.path, 'agent.json') });
  assert.deepEqual(readJson(first.settings), { api_url: base.url, identity_provider: 'dev' });
  mode(first.settings, 0o600);
  assert.deepEqual(readdirSync(bin).sort(), [
    'subspace_fleets.mjs', 'subspace_irc.mjs', 'subspace_irc.py', 'subspace_token.mjs', 'subspace_token.py', 'subspace_workos.mjs',
  ]);
  for (const name of ['subspace_token.py', 'subspace_irc.py']) assert.equal(readFileSync(join(bin, name), 'utf8'), 'old');
  assert.deepEqual(readFileSync(first.helper), readFileSync(kit));
  assert.match(readFileSync(join(bin, 'subspace_irc.mjs'), 'utf8'), /independently built IRC helper/);
  mode(first.helper, 0o755);
  mode(join(bin, 'subspace_irc.mjs'), 0o755);
  f.config({ ...readJson(first.settings), extra: 'preserved' });
  success(await run(f, ['--setup', '--api-url', base.url + '/api/'], { script: first.helper }));
  assert.equal(readJson(first.settings).extra, 'preserved');
  failure(await run(f, ['--setup', '--api-url', other.url], { script: kit }), /agent.json names another.*--replace/);
  assert.ok(other.requests.every(entry => entry.path === '/config.json'));
  assert.equal(readJson(first.settings).api_url, base.url);
  success(await run(f, ['--setup', '--replace', '--api-url', other.url], { script: kit }));
  assert.deepEqual(readJson(first.settings), { api_url: other.url, identity_provider: 'dev' });
  assert.equal(other.requests.find(entry => entry.path === '/api/v1/me').auth, 'Bearer fixture-dev');
});

test('setup starts WorkOS browser sign-in once, then reuses the saved session', async t => {
  const f = fixture(t);
  const base = await api(t, [workos]);
  const authority = await workosFixture(t);
  const kit = setupKit(f);
  f.config(workosConfig(base.url, authority.url));
  const result = JSON.parse(success(await run(f, ['--setup'], { script: kit, env: { FIXTURE_BROWSER: 'open' } })));
  assert.equal(result.sign_in, 'workos');
  assert.deepEqual(result.account, account);
  assert.equal(authority.requests.length, 1);
  rmSync(join(f.path, 'browser-url'));
  assert.deepEqual(JSON.parse(success(await run(f, ['--setup'], { script: result.helper }))), result);
  assert.equal(authority.requests.length, 1);
  assert.equal(existsSync(join(f.path, 'browser-url')), false);
});

test('describe prints the selected URL and provider without signing in', async t => {
  const f = fixture(t);
  const base = await api(t, [workos, dev]);
  assert.deepEqual(JSON.parse(success(await run(f, ['--api-url', base.url + '/api/', '--describe']))),
    { api_url: base.url, mcp_url: base.url + '/mcp', sign_in: 'workos', hosted: true });
  assert.deepEqual(JSON.parse(success(await run(f, ['--describe']))),
    { api_url: 'http://127.0.0.1:3000', mcp_url: 'http://127.0.0.1:3000/mcp', sign_in: 'dev', hosted: false });
  assert.deepEqual(JSON.parse(success(await run(f, ['--api-url', base.url, '--sign-in', 'dev', '--describe']))),
    { api_url: base.url, mcp_url: base.url + '/mcp', sign_in: 'dev', hosted: true });
  assert.deepEqual(base.requests.map(entry => entry.path), ['/config.json']);
  assert.equal(existsSync(join(f.path, 'browser-url')), false);
});

test('empty and unsubstituted flag and file values are treated as unset', async t => {
  const f = fixture(t);
  const base = await api(t, [workos]);
  f.config({ api_url: base.url, identity_provider: missing, workos_client_id: missing,
    workos_api_url: '', workos_redirect_port: missing, paired_profile: missing });
  const value = JSON.parse(success(await moduleRun(f, load)));
  assert.equal(value.provider, 'workos');
  assert.deepEqual(value.workos, { clientId: workos.clientId, apiUrl: 'https://api.workos.com', redirectPort: 0 });
  const description = JSON.parse(success(await run(f, ['--api-url', missing, '--config', '',
    '--sign-in', missing, '--target', missing, '--mcp-endpoint', missing, '--describe'])));
  assert.equal(description.sign_in, 'workos');
  // The plugin's blank address setting falls back to the saved API.
  const blank = JSON.parse(success(await run(f, ['--api-url', '', '--sign-in', 'auto', '--describe'])));
  assert.deepEqual([blank.api_url, blank.sign_in], [base.url, 'workos']);
  f.config({ api_url: missing, identity_provider: '', dev_email: missing, dev_organisation: '' });
  assert.equal(JSON.parse(success(await run(f, ['--describe']))).sign_in, 'dev');
});
