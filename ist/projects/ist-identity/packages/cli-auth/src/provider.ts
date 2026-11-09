/**
 * IdP token exchange against identity-api.
 *
 * POST /api/auth/provider  { provider, idToken }  ->  { uid, token, username|null }
 *
 * The canonical IST uid IS the verified Firebase uid (sub); identity-api adopts
 * it directly and issues the IST JWT. Username may be null until registered.
 */

import { verboseRequest, verboseResponse, verboseLog } from './debug.js';

/** Supported external identity providers. */
export type IdpProvider = 'firebase';

/** Result of a successful provider exchange. */
export interface ProviderExchangeResult {
  uid: string;
  token: string;
  username: string | null;
}

/**
 * Exchange an external IdP idToken for an IST session (uid + IST JWT).
 * Throws on non-2xx responses.
 */
export async function exchangeProviderToken(
  apiUrl: string,
  provider: IdpProvider,
  idToken: string,
): Promise<ProviderExchangeResult> {
  const url = `${apiUrl}/api/auth/provider`;
  verboseRequest('POST', url);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, idToken }),
  });
  verboseResponse(res.status, res.statusText);

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Provider exchange failed: HTTP ${res.status} ${body}`.trim());
  }

  const data = (await res.json()) as { uid?: string; token?: string; username?: string | null };
  if (!data.uid || !data.token) {
    throw new Error('Provider exchange returned an incomplete response (missing uid/token)');
  }
  verboseLog(`Exchanged idToken -> uid ${data.uid}, username ${data.username ?? '(none)'}`);

  return { uid: data.uid, token: data.token, username: data.username ?? null };
}
