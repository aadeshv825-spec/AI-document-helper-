// -------------------------------------------------------------
// Google OAuth 2.0 access-token verification (web sign-in)
// -------------------------------------------------------------
//
// The web sign-in endpoint receives an OAuth access token from the browser.
// Identity MUST come from Google, never from the request body: an attacker
// who holds their own valid access token must never be able to authenticate
// as another account by also sending a victim's email, sub, name or picture.
//
// Verification therefore happens in two authoritative steps:
//   1. tokeninfo endpoint: proves the token is Google-issued, unexpired and
//      minted for this application's web client (audience check).
//   2. UserInfo endpoint (OIDC): fetches the identity bound to that exact
//      token. The account identity is built EXCLUSIVELY from this response.
//
// Both endpoints are overridable through GOOGLE_TOKENINFO_URL and
// GOOGLE_USERINFO_URL so tests can run against a local mock without touching
// the public internet.

export interface GoogleAccessTokenProfile {
  sub: string;
  email: string;
  name?: string;
  picture?: string;
}

// A flat shape (rather than a discriminated union) keeps call sites simple
// even when TypeScript's strict-null narrowing is not enabled in this project.
export interface GoogleAccessTokenCheck {
  ok: boolean;
  status?: number;
  error?: string;
  profile?: GoogleAccessTokenProfile;
}

export interface GoogleAccessTokenVerifyOptions {
  /** Test seam: replaces the tokeninfo HTTP call. */
  fetchTokenInfo?: (token: string) => Promise<{ status: number; body: any }>;
  /** Test seam: replaces the UserInfo HTTP call. */
  fetchUserInfo?: (token: string) => Promise<{ status: number; body: any }>;
}

const DEFAULT_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const DEFAULT_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function isTruthyVerified(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * Verifies a Google OAuth 2.0 access token and returns the identity that
 * Google itself binds to it. Never trusts caller-supplied profile fields.
 */
export async function verifyGoogleAccessToken(
  accessToken: string,
  webClientId: string,
  options: GoogleAccessTokenVerifyOptions = {}
): Promise<GoogleAccessTokenCheck> {
  const token = (accessToken || '').trim();
  if (!token) {
    return { ok: false, status: 400, error: 'Missing Google access token.' };
  }
  if (!webClientId) {
    return {
      ok: false,
      status: 503,
      error: 'Google Sign-In is not configured on the server.',
    };
  }

  // --- Step 1: tokeninfo (audience + expiry) --------------------------------
  let tokenInfo: any;
  try {
    const url = (process.env.GOOGLE_TOKENINFO_URL || DEFAULT_TOKENINFO_URL).trim();
    const res = options.fetchTokenInfo
      ? await options.fetchTokenInfo(token)
      : await fetchJson(`${url}?access_token=${encodeURIComponent(token)}`);
    if (res.status !== 200 || !res.body) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid or expired Google OAuth access token.',
      };
    }
    tokenInfo = res.body;
  } catch (err: any) {
    console.error('[GoogleAuth] tokeninfo lookup failed:', err?.message || err);
    return {
      ok: false,
      status: 502,
      error: 'Could not verify the Google access token right now. Please try again.',
    };
  }

  // Audience: the token must have been minted for this application's web
  // client. A missing audience is a rejection, never a pass.
  const aud = typeof tokenInfo.aud === 'string' ? tokenInfo.aud : '';
  const azp = typeof tokenInfo.azp === 'string' ? tokenInfo.azp : '';
  const audienceOk = (aud !== '' && aud === webClientId) || (azp !== '' && azp === webClientId);
  if (!audienceOk) {
    return {
      ok: false,
      status: 401,
      error: 'Token audience does not match this application client.',
    };
  }

  // Expiry: reject anything already expired or with no remaining lifetime.
  const expSec = Number(tokenInfo.exp);
  if (!Number.isFinite(expSec) || expSec <= Math.floor(Date.now() / 1000)) {
    return { ok: false, status: 401, error: 'Google OAuth access token has expired.' };
  }
  const expiresIn = Number(tokenInfo.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn <= 0) {
    return { ok: false, status: 401, error: 'Google OAuth access token has expired.' };
  }

  // --- Step 2: UserInfo (authoritative identity) ----------------------------
  let profile: any;
  try {
    const url = (process.env.GOOGLE_USERINFO_URL || DEFAULT_USERINFO_URL).trim();
    const res = options.fetchUserInfo
      ? await options.fetchUserInfo(token)
      : await fetchJson(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status !== 200 || !res.body) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid or expired Google OAuth access token.',
      };
    }
    profile = res.body;
  } catch (err: any) {
    console.error('[GoogleAuth] UserInfo lookup failed:', err?.message || err);
    return {
      ok: false,
      status: 502,
      error: 'Could not verify the Google access token right now. Please try again.',
    };
  }

  const sub = typeof profile.sub === 'string' ? profile.sub.trim() : '';
  const email = typeof profile.email === 'string' ? profile.email.trim().toLowerCase() : '';
  const name = typeof profile.name === 'string' ? profile.name.trim() : '';
  const picture = typeof profile.picture === 'string' ? profile.picture.trim() : '';

  if (!sub) {
    return { ok: false, status: 401, error: 'Google did not return a valid account identifier.' };
  }
  if (!email || !email.includes('@')) {
    return { ok: false, status: 401, error: 'Google did not return a valid email address.' };
  }
  if (!isTruthyVerified(profile.email_verified)) {
    return { ok: false, status: 401, error: 'Google account email is not verified.' };
  }

  // Identity is built exclusively from the verified Google response.
  return {
    ok: true,
    profile: {
      sub,
      email,
      name: name || undefined,
      picture: picture || undefined,
    },
  };
}
