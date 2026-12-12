import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

const jsonHeaders = { Accept: 'application/json', 'Content-Type': 'application/json' };

function browserUrl(settings, redirectUri, verifier, state) {
  const query = new URLSearchParams({
    client_id: settings.workos.clientId, redirect_uri: redirectUri, response_type: 'code', provider: 'authkit',
    state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  return `${settings.workos.apiUrl}/user_management/authorize?${query}`;
}

export function workosFlow({ requestJson, jwtClaims, TokenError }) {
  async function browserCode(settings, verifier) {
    const state = randomBytes(32).toString('base64url');
    let finish;
    const code = new Promise(fulfil => { finish = fulfil; });
    const server = createServer((incoming, response) => {
      const url = new URL(incoming.url, 'http://127.0.0.1');
      const states = url.searchParams.getAll('state');
      const codes = url.searchParams.getAll('code');
      const reply = (status, message, done) => {
        response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        response.end(message, done);
      };
      if (incoming.method !== 'GET' || url.pathname !== '/callback') return reply(404, 'Unknown callback path.');
      if (states.length !== 1 || states[0] !== state) return reply(400, 'Invalid sign-in state.');
      if (url.searchParams.has('error')) {
        reply(400, 'Sign-in was refused. Return to your terminal.', () => finish(''));
      } else if (codes.length === 1 && codes[0]) {
        reply(200, 'Return to your terminal to finish signing in.', () => finish(codes[0]));
      } else {
        reply(400, 'Missing authorisation code.');
      }
    });
    let timer;
    try {
      server.listen(settings.workos.redirectPort, '127.0.0.1');
      await once(server, 'listening');
      const url = browserUrl(settings, `http://127.0.0.1:${server.address().port}/callback`, verifier, state);
      const [command, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
        : [process.platform === 'darwin' ? 'open' : 'xdg-open'];
      try {
        const browser = spawn(command, [...args, url], { detached: true, stdio: 'ignore', windowsHide: true });
        browser.unref();
        await once(browser, 'spawn');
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
      reply = await requestJson(`${settings.workos.apiUrl}/user_management/authenticate`, {
        method: 'POST', headers: jsonHeaders, body: JSON.stringify({ client_id: settings.workos.clientId, ...grant }),
      }, 1024 * 1024);
    } catch (error) {
      if (error instanceof TokenError) throw error;
      throw new TokenError('Could not read the WorkOS authentication response.');
    }
    if (reply.status < 200 || reply.status >= 300) {
      throw new TokenError(`WorkOS authentication returned HTTP ${reply.status}.`);
    }
    let claims;
    const { access_token, refresh_token } = reply.body ?? {};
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

  return {
    async authorisationGrant(settings) {
      const verifier = randomBytes(32).toString('base64url');
      const code = await browserCode(settings, verifier);
      return { grant_type: 'authorization_code', code, code_verifier: verifier };
    },
    authenticate,
    refresh(settings, session) {
      return authenticate(settings, {
        grant_type: 'refresh_token', refresh_token: session.refresh_token, organization_id: session.organisation,
      }, session);
    },
  };
}
