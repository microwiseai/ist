/**
 * Configuration for CLI auth.
 *
 * Convergence seam: the identity API URL, the hosted login-page URL, and the
 * Firebase web config are all externalized (defaults + env overrides) so the
 * web auth surface can be repointed at the future @ist/identity-react hosted
 * page by changing a URL only — no code changes.
 */

/** Default identity API URL (live, Phase A4). */
export const DEFAULT_API_URL = 'https://ist-identity-api.sisung-kim1.workers.dev';

/**
 * Loopback port for the browser login callback. The IdP login web page posts
 * the obtained provider idToken back to http://127.0.0.1:<port>/callback.
 * Fixed at 9876 to match the legacy 0.2.x/0.3.x flow.
 */
export const LOGIN_CALLBACK_PORT = 9876;

/**
 * URL of an externally hosted IdP login web page (runs Firebase in the browser;
 * the CLI only receives the resulting idToken).
 *
 * Empty string => use the package's built-in embedded login page served from
 * the loopback server itself (decision A — self-contained, zero external deps).
 *
 * Hosted page shipped: the static login page is deployed to Cloudflare Pages at
 * https://ist-login.pages.dev (source: packages/cli-login-page). We converge on
 * that single HTTPS web auth surface — http://localhost + signInWithPopup broke
 * on third-party-cookie/storage-partitioned browsers. The loopback server still
 * receives the same /callback POST; only the page that runs Firebase moved to
 * HTTPS. The IST_LOGIN_URL env override seam is preserved (see getLoginUrl).
 */
export const DEFAULT_LOGIN_URL = 'https://ist-login.pages.dev';

/**
 * Firebase web config for the browser login page (project: integrated-session).
 * These are PUBLIC client values (safe to embed), but kept externalizable so the
 * project can be repointed via env without a rebuild.
 */
export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId: string;
  measurementId?: string;
}

/** Default Firebase web config (public values, project integrated-session). */
export const DEFAULT_FIREBASE_CONFIG: FirebaseWebConfig = {
  apiKey: 'AIzaSyAxWfDYLtbKUP2JF29RSouzxjAqLEJuoBU',
  authDomain: 'integrated-session.firebaseapp.com',
  projectId: 'integrated-session',
  storageBucket: 'integrated-session.firebasestorage.app',
  messagingSenderId: '1073259027923',
  appId: '1:1073259027923:web:78cb352780609b59f22326',
  measurementId: 'G-97VSBQJ5R9',
};

/** Get the identity API URL (overridable via IST_API_URL env). */
export function getApiUrl(): string {
  return process.env.IST_API_URL || DEFAULT_API_URL;
}

/** Get the hosted login page URL, or '' to use the embedded page. */
export function getLoginUrl(): string {
  return process.env.IST_LOGIN_URL || DEFAULT_LOGIN_URL;
}

/**
 * Get the Firebase web config. Individual fields are overridable via env
 * (IST_FIREBASE_API_KEY, IST_FIREBASE_AUTH_DOMAIN, IST_FIREBASE_PROJECT_ID,
 * IST_FIREBASE_APP_ID) so the project can be repointed without a rebuild.
 */
export function getFirebaseConfig(): FirebaseWebConfig {
  return {
    ...DEFAULT_FIREBASE_CONFIG,
    apiKey: process.env.IST_FIREBASE_API_KEY || DEFAULT_FIREBASE_CONFIG.apiKey,
    authDomain: process.env.IST_FIREBASE_AUTH_DOMAIN || DEFAULT_FIREBASE_CONFIG.authDomain,
    projectId: process.env.IST_FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_CONFIG.projectId,
    appId: process.env.IST_FIREBASE_APP_ID || DEFAULT_FIREBASE_CONFIG.appId,
  };
}
