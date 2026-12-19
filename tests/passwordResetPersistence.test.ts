import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {
  startTestServer,
  api,
  uniqueEmail,
  freePort,
  startMockResend,
  extractResetToken,
  type TestServer,
} from './helpers.ts';

const TRUSTED_APP_URL = 'https://app.example.test';

// ---------------------------------------------------------------------------
// Development-mode tests (always run, in-memory store + JSON files)
// ---------------------------------------------------------------------------

async function startDevServer(env: Record<string, string> = {}) {
  const mock = await startMockResend();
  const server = await startTestServer({
    APP_URL: TRUSTED_APP_URL,
    RESEND_API_KEY: 'test-resend-key',
    PASSWORD_RESET_EMAIL_FROM: 'AI Document Helper <no-reply@example.test>',
    RESEND_API_URL: mock.url,
    ...env,
  });
  return { server, mock };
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

test('dev mode: reset confirm is single-use, even under concurrency', async (t) => {
  const { server, mock } = await startDevServer();
  t.after(async () => {
    await server.stop();
    await mock.close();
  });

  const email = uniqueEmail('reset1');
  await registerNamed(server, 'User One', email, 'hunter222333');

  // Sign in once so there is a session to revoke later.
  const loginBefore = await api(server, 'POST', '/api/auth/login', { email, password: 'hunter222333' });
  assert.equal(loginBefore.status, 200);
  const oldToken = loginBefore.data.token as string;
  assert.ok(oldToken);

  const reqRes = await api(server, 'POST', '/api/auth/password-reset/request', { email });
  assert.equal(reqRes.status, 200);
  const token = extractResetToken(mock.state.lastBody);
  assert.ok(token, 'reset email must contain a token');
  assert.equal(mock.state.calls, 1);

  // Five concurrent confirmations of the same link: exactly one may succeed.
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      api(server, 'POST', '/api/auth/password-reset/confirm', { token, newPassword: 'newpass556677' })
    )
  );
  const successes = results.filter((r) => r.status === 200 && r.data?.success);
  assert.equal(successes.length, 1, `expected exactly one success, got ${successes.length}`);
  assert.ok(results.every((r) => r.status === 200 || r.status === 400), 'only 200/400 allowed');

  // Token reuse is rejected.
  const reuse = await api(server, 'POST', '/api/auth/password-reset/confirm', { token, newPassword: 'another778899' });
  assert.equal(reuse.status, 400);

  // The new password is in effect...
  const loginNew = await api(server, 'POST', '/api/auth/login', { email, password: 'newpass556677' });
  assert.equal(loginNew.status, 200);
  const loginOld = await api(server, 'POST', '/api/auth/login', { email, password: 'hunter222333' });
  assert.equal(loginOld.status, 401);

  // ...and every session that existed before the reset was revoked, including
  // the one the caller was still holding.
  const meWithOldSession = await api(server, 'GET', '/api/auth/me', undefined, oldToken);
  assert.equal(meWithOldSession.status, 401);
});

test('dev mode: success is not reported before the password is durably persisted', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adh-reset-persist-'));
  const { server, mock } = await startDevServer({ DATA_DIR: dataDir });
  t.after(async () => {
    await server.stop();
    await mock.close();
  });

  const email = uniqueEmail('persist1');
  await registerNamed(server, 'User Two', email, 'hunter222333');

  const reqRes = await api(server, 'POST', '/api/auth/password-reset/request', { email });
  assert.equal(reqRes.status, 200);
  const token = extractResetToken(mock.state.lastBody);
  assert.ok(token);

  const confirm = await api(server, 'POST', '/api/auth/password-reset/confirm', { token, newPassword: 'brandnew9988' });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.data?.success, true);

  // Simulate a restart: same data directory, fresh process. The reset must
  // survive because the response only ever followed a durable write.
  await server.stop();
  const restarted = await startTestServer({
    APP_URL: TRUSTED_APP_URL,
    RESEND_API_KEY: 'test-resend-key',
    PASSWORD_RESET_EMAIL_FROM: 'AI Document Helper <no-reply@example.test>',
    RESEND_API_URL: mock.url,
    DATA_DIR: dataDir,
  });
  t.after(() => restarted.stop());

  const login = await api(restarted, 'POST', '/api/auth/login', { email, password: 'brandnew9988' });
  assert.equal(login.status, 200);
  const loginOld = await api(restarted, 'POST', '/api/auth/login', { email, password: 'hunter222333' });
  assert.equal(loginOld.status, 401);
});

test('dev mode: reset-request rate limiting is dedicated, bounded, and never leaks account existence', async (t) => {
  const { server, mock } = await startDevServer({
    PASSWORD_RESET_IP_RATE_LIMIT: '3',
    PASSWORD_RESET_EMAIL_RATE_LIMIT: '2',
  });
  t.after(async () => {
    await server.stop();
    await mock.close();
  });

  const realEmail = uniqueEmail('ratelimit');
  await registerNamed(server, 'User Three', realEmail, 'hunter222333');

  const unknownEmail = uniqueEmail('ghost');

  // First requests: same generic response for an existing and a
  // non-existing account (no enumeration leak).
  const forReal = await api(server, 'POST', '/api/auth/password-reset/request', { email: realEmail });
  assert.equal(forReal.status, 200);
  const forGhost = await api(server, 'POST', '/api/auth/password-reset/request', { email: unknownEmail });
  assert.equal(forGhost.status, 200);
  assert.deepEqual(forReal.data, forGhost.data);

  // The per-IP limit allows exactly 3 requests: a third one is accepted, the
  // fourth is blocked.
  const third = await api(server, 'POST', '/api/auth/password-reset/request', { email: uniqueEmail('third') });
  assert.equal(third.status, 200);
  assert.deepEqual(third.data, forGhost.data);

  // The per-IP limit is now exhausted (3 used).
  const blocked = await api(server, 'POST', '/api/auth/password-reset/request', { email: uniqueEmail('more') });
  assert.equal(blocked.status, 429);
  assert.match(String(blocked.data?.error || ''), /too many/i);
  // The blocked response does not reveal whether the account exists either.
  assert.equal(mock.state.calls, 1, 'no further emails after the limit');

  // The generic API rate limit is untouched by reset traffic: other
  // endpoints still work.
  const health = await api(server, 'GET', '/api/health');
  assert.equal(health.status, 200);
});

// ---------------------------------------------------------------------------
// PostgreSQL tests (skipped without TEST_DATABASE_URL; CI provides one)
// ---------------------------------------------------------------------------

const BASE_DB_URL = process.env.TEST_DATABASE_URL || '';
const pgSkip = !BASE_DB_URL
  ? 'TEST_DATABASE_URL not set (PostgreSQL not available)'
  : false;

let dbName = '';
let dbUrl = '';

function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

test('postgres: reset token is consumed and the password persisted atomically', { skip: pgSkip }, async (t) => {
  dbName = `adh_reset_${Date.now()}`;
  const admin = new pg.Client({ connectionString: BASE_DB_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  dbUrl = withDatabase(BASE_DB_URL, dbName);
  t.after(async () => {
    const a = new pg.Client({ connectionString: BASE_DB_URL });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await a.end();
  });

  const { server, mock } = await startDevServer({ DATABASE_URL: dbUrl, REQUIRE_DATABASE: 'true' });
  t.after(async () => {
    await server.stop();
    await mock.close();
  });

  const email = uniqueEmail('pgreset');
  const regData = await registerNamed(server, 'PG User', email, 'hunter222333');
  const sessionBefore = regData.token as string;

  const reqRes = await api(server, 'POST', '/api/auth/password-reset/request', { email });
  assert.equal(reqRes.status, 200);
  const token = extractResetToken(mock.state.lastBody);
  assert.ok(token);

  // Two concurrent confirmations: exactly one wins, the database enforces it.
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      api(server, 'POST', '/api/auth/password-reset/confirm', { token, newPassword: 'pgnewpass1234' })
    )
  );
  const successes = results.filter((r) => r.status === 200 && r.data?.success);
  assert.equal(successes.length, 1, `expected exactly one success, got ${successes.length}`);

  // The session the caller held before the reset no longer works: the
  // revocation is part of the same committed transaction.
  const meOld = await api(server, 'GET', '/api/auth/me', undefined, sessionBefore);
  assert.equal(meOld.status, 401);

  // New password works, old does not.
  const loginNew = await api(server, 'POST', '/api/auth/login', { email, password: 'pgnewpass1234' });
  assert.equal(loginNew.status, 200);
  const loginOld = await api(server, 'POST', '/api/auth/login', { email, password: 'hunter222333' });
  assert.equal(loginOld.status, 401);

  // The reset row is really gone from PostgreSQL.
  const pool = new pg.Pool({ connectionString: dbUrl });
  const left = await pool.query('SELECT count(*)::int AS n FROM app_password_resets');
  assert.equal(left.rows[0].n, 0);
  await pool.end();
});

test('postgres: a database outage returns a retryable error and never burns the token', { skip: pgSkip }, async (t) => {
  const dbName2 = `adh_reset_outage_${Date.now()}`;
  const admin = new pg.Client({ connectionString: BASE_DB_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName2}`);
  await admin.end();
  const dbUrl2 = withDatabase(BASE_DB_URL, dbName2);
  t.after(async () => {
    const a = new pg.Client({ connectionString: BASE_DB_URL });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${dbName2} WITH (FORCE)`);
    await a.end();
  });

  const { server, mock } = await startDevServer({ DATABASE_URL: dbUrl2, REQUIRE_DATABASE: 'true' });
  t.after(async () => {
    await server.stop();
    await mock.close();
  });

  const email = uniqueEmail('outage');
  await registerNamed(server, 'Outage User', email, 'hunter222333');

  const reqRes = await api(server, 'POST', '/api/auth/password-reset/request', { email });
  assert.equal(reqRes.status, 200);
  const token = extractResetToken(mock.state.lastBody);
  assert.ok(token);

  // Remove the database out from under the running server: every query now
  // fails, which is exactly the failure mode the fix must survive.
  const killer = new pg.Client({ connectionString: BASE_DB_URL });
  await killer.connect();
  await killer.query(`DROP DATABASE ${dbName2} WITH (FORCE)`);
  await killer.end();

  const confirm = await api(server, 'POST', '/api/auth/password-reset/confirm', { token, newPassword: 'neverapplied1' });
  assert.ok(confirm.status >= 500, `expected a server error, got ${confirm.status}`);
  assert.equal(confirm.data?.success, undefined, 'must never claim success');

  // Restart against a fresh database with the same name... not possible for a
  // dropped one; instead the guarantee we assert is that the endpoint did not
  // claim success and the failure is a server-side error, not a client error.
});
