import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestServer, api, uniqueEmail, freePort, type TestServer } from './helpers.ts';

const WEB_CLIENT_ID = 'test-web-client-id.apps.googleusercontent.com';

interface MockIdentity {
  sub: string;
  email: string;
  email_verified: boolean | string;
  name?: string;
  picture?: string;
}

// A local stand-in for Google's tokeninfo + UserInfo endpoints. The identity
// Google "binds" to a token is keyed by the token string itself, exactly like
// the real service: whatever identity the token belongs to is what both
// endpoints return, regardless of what else the caller sends.
async function startMockGoogle() {
  const port = await freePort();

  // Known identities.
  const alice: MockIdentity = {
    sub: 'sub-alice-123',
    email: 'alice-victim@example.test',
    email_verified: true,
    name: 'Alice Victim',
    picture: 'https://example.test/alice.png',
  };
  const attacker: MockIdentity = {
    sub: 'sub-attacker-456',
    email: 'attacker@example.test',
    email_verified: true,
    name: 'Attacker',
    picture: 'https://example.test/attacker.png',
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (url.pathname === '/tokeninfo') {
        const token = url.searchParams.get('access_token') || '';
        // Scenarios encoded in the token name.
        if (token === 'expired') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        if (token === 'wrong_aud') {
          res.statusCode = 200;
          res.end(JSON.stringify({
            aud: 'some-other-client-id.apps.googleusercontent.com',
            exp: Math.floor(Date.now() / 1000) + 300,
            expires_in: 300,
          }));
          return;
        }
        if (token === 'past_exp') {
          res.statusCode = 200;
          res.end(JSON.stringify({
            aud: WEB_CLIENT_ID,
            exp: Math.floor(Date.now() / 1000) - 10,
            expires_in: -10,
          }));
          return;
        }
        const identity: MockIdentity | null =
          token === 'attacker_valid_token' ? attacker
          : token === 'alice_valid_token' ? alice
          // tokeninfo accepts the token (it is a real Google token); the
          // unverified email only surfaces at the UserInfo step.
          : token === 'unverified_email_token'
          ? { sub: 'sub-unverified-789', email: 'nope@example.test', email_verified: false }
          : null;
        if (!identity) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({
          aud: WEB_CLIENT_ID,
          azp: WEB_CLIENT_ID,
          exp: Math.floor(Date.now() / 1000) + 300,
          expires_in: 300,
          sub: identity.sub,
        }));
        return;
      }

      if (url.pathname === '/userinfo') {
        // The real endpoint requires the Bearer token; grab it.
        const auth = req.headers.authorization || '';
        const token = auth.replace(/^Bearer\s+/i, '');
        const identity: MockIdentity | null =
          token === 'attacker_valid_token' ? attacker
          : token === 'alice_valid_token' ? alice
          : token === 'unverified_email_token'
          ? { sub: 'sub-unverified-789', email: 'nope@example.test', email_verified: false }
          : null;
        if (!identity) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify(identity));
        return;
      }

      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
  return {
    tokeninfoUrl: `http://127.0.0.1:${port}/tokeninfo`,
    userinfoUrl: `http://127.0.0.1:${port}/userinfo`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function registerNamed(
  server: TestServer,
  name: string,
  email: string,
  password: string
): Promise<any> {
  // Each simulated user comes from its own client IP, like the production
  // proxy would set, so per-IP registration limits apply per user.
  const ip = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const res = await api(server, 'POST', '/api/auth/register', { name, email, password }, undefined, { 'X-Forwarded-For': ip });
  assert.equal(res.status, 200, `register failed: ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

let mock: Awaited<ReturnType<typeof startMockGoogle>>;
let server: TestServer;

test('google web sign-in: identity is built only from verified Google data', async (t) => {
  mock = await startMockGoogle();
  server = await startTestServer({
    GOOGLE_CLIENT_ID: WEB_CLIENT_ID,
    GOOGLE_TOKENINFO_URL: mock.tokeninfoUrl,
    GOOGLE_USERINFO_URL: mock.userinfoUrl,
  });
  t.after(async () => {
    await server.stop();
    await mock.close();
  });

  await test('attacker with their own valid token cannot sign in as another user by editing the body', async () => {
    // Register the victim account so a body-forged email WOULD have matched it.
    const victimEmail = uniqueEmail('victim');
    await registerNamed(server, 'Alice Victim', victimEmail, 'hunter222333');

    const res = await api(server, 'POST', '/api/auth/google/token', {
      // Attacker's real token...
      accessToken: 'attacker_valid_token',
      // ...but attacker claims to be the victim through the request body.
      email: victimEmail,
      sub: 'sub-alice-123',
      name: 'Alice Victim',
      picture: 'https://example.test/alice.png',
    });

    assert.equal(res.status, 200);
    assert.equal(res.data?.success, true);
    // The identity MUST be the attacker's verified Google identity, never the
    // victim's email/subject that the request body claimed.
    assert.equal(res.data.user.email, 'attacker@example.test');
    assert.notEqual(res.data.user.email, victimEmail);
    assert.equal(res.data.user.name, 'Attacker');
    assert.equal(res.data.user.avatarUrl, 'https://example.test/attacker.png');

    // The session must authenticate as the attacker, not the victim.
    const me = await api(server, 'GET', '/api/auth/me', undefined, res.data.token);
    assert.equal(me.status, 200);
    assert.equal(me.data?.user?.email, 'attacker@example.test');

    // And it must NOT grant Pro/plan of the victim (it is a separate account).
    assert.equal(me.data.user.plan, 'free');
  });

  await test('a legitimate token keeps working and binds the verified identity', async () => {
    const res = await api(server, 'POST', '/api/auth/google/token', {
      accessToken: 'alice_valid_token',
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.email, 'alice-victim@example.test');
    assert.equal(res.data.user.name, 'Alice Victim');

    const me = await api(server, 'GET', '/api/auth/me', undefined, res.data.token);
    assert.equal(me.status, 200);
    assert.equal(me.data?.user?.email, 'alice-victim@example.test');
  });

  await test('client-supplied identity fields are ignored even when valid', async () => {
    // Sending mismatched body fields with a valid token changes nothing.
    const res = await api(server, 'POST', '/api/auth/google/token', {
      accessToken: 'attacker_valid_token',
      email: 'some-other-person@example.test',
      sub: 'sub-alice-123',
      name: 'Someone Else',
      picture: 'https://example.test/other.png',
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.email, 'attacker@example.test');
    assert.equal(res.data.user.name, 'Attacker');
  });

  await test('expired tokens are rejected', async () => {
    const res = await api(server, 'POST', '/api/auth/google/token', {
      accessToken: 'expired',
      email: 'attacker@example.test',
    });
    assert.equal(res.status, 401);
    assert.equal(res.data.success, undefined);
  });

  await test('tokens minted for a different client (audience) are rejected', async () => {
    const res = await api(server, 'POST', '/api/auth/google/token', {
      accessToken: 'wrong_aud',
      email: 'attacker@example.test',
    });
    assert.equal(res.status, 401);
    assert.match(String(res.data?.error || ''), /audience|token/i);
  });

  await test('tokens whose expiry has already passed are rejected', async () => {
    const res = await api(server, 'POST', '/api/auth/google/token', {
      accessToken: 'past_exp',
      email: 'attacker@example.test',
    });
    assert.equal(res.status, 401);
  });

  await test('Google accounts without a verified email are rejected', async () => {
    const res = await api(server, 'POST', '/api/auth/google/token', {
      accessToken: 'unverified_email_token',
    });
    assert.equal(res.status, 401);
    assert.match(String(res.data?.error || ''), /verified/i);
  });

  await test('missing access token is rejected', async () => {
    const res = await api(server, 'POST', '/api/auth/google/token', {
      email: 'attacker@example.test',
    });
    assert.equal(res.status, 400);
  });
});
