import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { characterScopes, corporationScopes, queueScope, scope, skillsScope, time, UserError } from './config.js';

const origin = 'https://login.eveonline.com';
const loginCommand = 'Run the EVE login command to authorize your character.';

export function retryDelay(value, now, fallback) {
  if (value && /^\d+$/.test(value)) {
    const delay = Number(value) * time.second;
    if (Number.isSafeInteger(delay)) return Math.max(time.second, delay);
  }
  const date = Date.parse(value);
  return Number.isFinite(date) && date > now ? date - now : fallback;
}

export class Sso {
  constructor(config, store, fetcher = fetch) {
    this.config = config;
    this.store = store;
    this.fetcher = fetcher;
    this.keys = null;
  }

  async request(url, options = {}) {
    return this.fetcher(url, {
      ...options,
      headers: { 'User-Agent': this.config.userAgent, Accept: 'application/json', ...options.headers },
      signal: AbortSignal.timeout(7 * time.second),
      redirect: 'error',
    });
  }

  async verify(accessToken, expectedScopes) {
    if (!this.keys || this.keys.expires <= Date.now()) {
      const metadata = await this.request(`${origin}/.well-known/oauth-authorization-server`);
      if (!metadata.ok) {
        await metadata.body?.cancel();
        throw new Error('SSO metadata unavailable');
      }
      const url = new URL((await metadata.json()).jwks_uri);
      if (url.origin !== origin || url.username || url.password) throw new Error('Unexpected SSO key origin');
      const jwks = createRemoteJWKSet(url, {
        [customFetch]: (resource) => this.request(resource),
        cacheMaxAge: 15 * time.minute,
      });
      this.keys = { jwks, expires: Date.now() + 15 * time.minute };
    }
    const { payload } = await jwtVerify(accessToken, this.keys.jwks, {
      issuer: [origin, `${origin}/`, 'login.eveonline.com'],
      audience: 'EVE Online',
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'sub', 'aud'],
    });
    const character = /^CHARACTER:EVE:([1-9]\d*)$/.exec(payload.sub);
    if (!Array.isArray(payload.aud) || !payload.aud.includes(this.config.clientId) || !character) {
      throw new Error('Invalid SSO audience or subject');
    }
    const scopes = Array.isArray(payload.scp) ? payload.scp : String(payload.scp || '').split(/\s+/);
    if (scopes.length !== expectedScopes.length || !expectedScopes.every((permission) => scopes.includes(permission))) {
      throw new Error('Unexpected ESI permissions');
    }
    return { id: character[1], name: typeof payload.name === 'string' ? payload.name : null, exp: payload.exp * 1_000, scopes };
  }

  session(requiredScope = scope, characterId) {
    const active = this.store.get('character');
    const saved = characterId && (active?.id !== characterId || active.clientId !== this.config.clientId)
      ? this.store.get(`auth:${this.config.clientId}:${characterId}`) : active;
    if (!this.config.clientId) throw new UserError('Set EVE_CLIENT_ID in .env to enable character orders.');
    if (!saved || saved.clientId !== this.config.clientId || saved.revoked) throw new UserError(loginCommand, { code: 'AUTHORIZATION_REQUIRED' });
    if (!(saved.scopes || [scope]).includes(requiredScope)) {
      const option = corporationScopes.includes(requiredScope) ? ' with --corporation or set EVE_CORPORATION_WALLET_DIVISION' : '';
      throw new UserError(`Enable ${requiredScope} in your EVE app and run the EVE login command again for this character${option}.`,
        { code: 'MISSING_PERMISSION', context: { required_scope: requiredScope } });
    }
    return saved;
  }

  saveSession(saved, makeActive = false) {
    this.store.set(`auth:${saved.clientId}:${saved.id}`, saved);
    const active = this.store.get('character');
    if (makeActive || (active?.id === saved.id && active.clientId === saved.clientId)) this.store.set('character', saved);
  }

  characters() {
    const current = this.store.get('character');
    const saved = new Map(this.store.characters(this.config.clientId).map((character) => [character.id, character]));
    if (current?.clientId === this.config.clientId && current.id) saved.set(current.id, current);
    return [...saved.values()].map(({ id, name, scopes, revoked }) => ({
      id, name, active: id === current?.id, reauthorization_required: Boolean(revoked), scopes: revoked ? [] : scopes || [scope],
    }));
  }

  async exchange(parameters, current, expectedScopes = current?.scopes || [scope], { keepDefault = false } = {}) {
    const blockedUntil = this.store.get('guard:sso') || 0;
    if (blockedUntil > Date.now()) {
      throw new UserError(`EVE SSO is paused until ${new Date(blockedUntil).toISOString()}.`);
    }
    let response;
    let tokens;
    try {
      response = await this.request(`${origin}/v2/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.config.clientId, ...parameters }),
      });
      // Record the rate limit before reading a possible error body.
      if (response.status === 429) {
        const now = Date.now();
        const until = now + retryDelay(response.headers.get('Retry-After'), now, 5 * time.minute);
        this.store.set('guard:sso', until, until);
      }
      tokens = await response.json();
    } catch {
      this.slowDown();
      throw new UserError('EVE SSO did not return a usable response. Try again later.');
    }
    if (!response.ok) {
      if (current && tokens?.error === 'invalid_grant') {
        this.saveSession({ id: current.id, name: current.name ?? null, clientId: current.clientId, revoked: true });
        throw new UserError(`EVE SSO rejected the saved authorization. ${loginCommand}`);
      }
      this.slowDown();
      throw new UserError(`EVE SSO returned HTTP ${response.status}. Check the app registration or try again later.`);
    }

    const refreshToken = tokens?.refresh_token || current?.refreshToken;
    if (typeof tokens?.access_token !== 'string' || typeof refreshToken !== 'string') {
      this.slowDown();
      throw new UserError('EVE SSO did not return the required tokens.');
    }
    let identity;
    try {
      if (current && refreshToken !== current.refreshToken) {
        // Keep a rotated credential even if verification is temporarily unavailable.
        // It cannot authorize ESI calls until a token passes verification.
        this.saveSession({ ...current, refreshToken, exp: 0 });
      }
      identity = await this.verify(tokens.access_token, expectedScopes);
      if (current && current.id !== identity.id) throw new Error('Character changed');
    } catch {
      this.slowDown();
      throw new UserError('Could not verify the EVE SSO response. Check the app registration and requested scopes.');
    }
    const saved = { ...identity, clientId: this.config.clientId, accessToken: tokens.access_token, refreshToken };
    let makeActive = false;
    if (!current) {
      const previous = this.store.get('character');
      const hadDefault = previous?.id && previous.clientId === saved.clientId;
      if (hadDefault && previous.id !== saved.id) this.saveSession(previous);
      makeActive = !keepDefault || !hadDefault || previous.revoked;
    }
    this.saveSession(saved, makeActive);
    return saved;
  }

  slowDown() {
    const until = Math.max(this.store.get('guard:sso') || 0, Date.now() + time.minute);
    this.store.set('guard:sso', until, until);
  }

  async access(id, requiredScope) {
    const current = this.session(requiredScope, id);
    if (current.id !== id) throw new UserError('The authorized EVE character changed. Run the tool again.');
    if (current.exp > Date.now() + time.minute) return current.accessToken;
    return this.store.exclusive(async () => {
      const saved = this.session(requiredScope, id);
      if (saved.id !== id) throw new UserError('The authorized EVE character changed. Run the tool again.', { code: 'AUTHORIZATION_CHANGED' });
      if (saved.exp > Date.now() + time.minute) return saved.accessToken;
      const refreshed = await this.exchange({ grant_type: 'refresh_token', refresh_token: saved.refreshToken }, saved);
      return refreshed.accessToken;
    });
  }

  async login({ manual = false, corporation = false, skillsOnly = false, input, output } = {}) {
    if (!this.config.clientId) throw new UserError('Set EVE_CLIENT_ID in .env to the Client ID from CCP.');
    const callback = new URL(`http://127.0.0.1:${this.config.port}/callback`);
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const scopes = skillsOnly ? [skillsScope, queueScope]
      : corporation || this.config.corporationDivision ? [...characterScopes, ...corporationScopes] : characterScopes;
    const authorize = new URL(`${origin}/v2/oauth/authorize`);
    authorize.search = new URLSearchParams({
      response_type: 'code', client_id: this.config.clientId, redirect_uri: callback.href,
      scope: scopes.join(' '), state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const code = manual ? await manualCode(callback, authorize, state, input, output) : await browserCode(callback, authorize, state);
    return this.store.exclusive(() => this.exchange({
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback.href,
    }, null, scopes, { keepDefault: skillsOnly }));
  }
}

function callbackResult(url, callback, state) {
  if (url.origin !== callback.origin || url.pathname !== callback.pathname || url.username || url.password || url.hash) {
    return { status: 404, message: 'Unexpected EVE callback address.' };
  }
  const states = url.searchParams.getAll('state');
  if (states.length !== 1 || states[0] !== state) return { status: 400, message: 'Invalid EVE login state.' };

  const codes = url.searchParams.getAll('code');
  if (codes.length !== 1 || !codes[0] || url.searchParams.has('error')) {
    return { status: 400, message: 'EVE authorization was declined or interrupted.', complete: true };
  }
  return { status: 200, message: 'Authorization code received. Return to the terminal to finish.', code: codes[0], complete: true };
}

export async function manualCode(callback, authorize, state, input = process.stdin, output = process.stderr) {
  const reader = createInterface({
    input,
    // Keep the callback URL and authorization code out of the terminal transcript.
    terminal: Boolean(input.isTTY),
    output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
    historySize: 0,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.close();
  }, 5 * time.minute);
  try {
    output.write(`Open this URL in your browser and choose the character to authorize:\n${authorize.href}\n`);
    output.write('After EVE redirects to 127.0.0.1, paste the complete address from your browser here and press Enter. Input is hidden.\n');
    for await (const line of reader) {
      let url;
      try {
        url = new URL(line.trim());
      } catch {
        throw new UserError('Paste the complete EVE callback URL from the browser address bar.');
      }
      const { code, message } = callbackResult(url, callback, state);
      if (!code) throw new UserError(message);
      return code;
    }
    throw new UserError(timedOut ? 'EVE login timed out.' : 'EVE login ended before the callback URL was entered.');
  } finally {
    clearTimeout(timer);
    reader.close();
  }
}

function browserCode(callback, authorize, state) {
  return new Promise((resolve, reject) => {
    let done = false;
    const server = createServer((request, response) => {
      const reply = (status, message) => {
        response.writeHead(status, {
          'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer', Connection: 'close',
        });
        response.end(message);
      };
      let url;
      try {
        url = new URL(request.url, callback);
      } catch {
        reply(400, 'Invalid callback.');
        return;
      }
      if (done || request.headers.host !== callback.host || request.method !== 'GET') {
        reply(404, 'Unknown callback.');
        return;
      }
      const { status, message, code, complete } = callbackResult(url, callback, state);
      reply(status, message);
      if (complete) finish(code ? null : new UserError(message), code);
    });
    const timer = setTimeout(() => finish(new UserError('EVE login timed out.')), 5 * time.minute);
    function finish(error, code) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (server.listening) server.close();
      if (error) reject(error);
      else resolve(code);
    }
    server.on('error', () => finish(new UserError(`Could not listen on ${callback.origin} for the EVE login.`)));
    server.listen(Number(callback.port), callback.hostname, () => {
      console.error(`Open this URL in your browser and choose your trading character:\n${authorize.href}`);
    });
  });
}
