/**
 * Browser-based Firebase login via a localhost loopback server (decision A).
 *
 * Flow (the CLI never bundles or runs the Firebase SDK itself):
 *   1. Start an HTTP server on 127.0.0.1:<LOGIN_CALLBACK_PORT>.
 *   2. Open the user's browser to the login page:
 *        - a hosted page (getLoginUrl(), e.g. future @ist/identity-react), or
 *        - the embedded page served by this loopback server (default).
 *      The page runs Firebase Google sign-in in the BROWSER.
 *   3. The page POSTs { idToken } back to http://127.0.0.1:<port>/callback.
 *   4. We resolve with the idToken and shut the server down.
 *
 * Convergence seam: when the hosted @ist/identity-react page ships, set
 * IST_LOGIN_URL to it — this module is unchanged (it just opens that URL and
 * waits for the same /callback POST).
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createInterface, type Interface } from 'node:readline';
import { LOGIN_CALLBACK_PORT, getLoginUrl, getFirebaseConfig } from '../config.js';
import { verboseLog } from '../debug.js';
import { dim, cyan } from '../colors.js';

/** How long to wait for the browser to complete login before giving up. */
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Loose JWT-shape check for a pasted login code: three non-empty
 * dot-separated segments (header.payload.signature). We do not verify the
 * signature here — the identity API validates the token authoritatively.
 */
function isJwtFormat(s: string): boolean {
  const parts = s.split('.');
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

export interface IdTokenResult {
  idToken: string;
}

interface CallbackPayload {
  idToken?: string;
  [k: string]: unknown;
}

/** CORS headers so a cross-origin hosted page may POST to the loopback. */
function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

/** Read a request body as text (bounded). */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

/**
 * Obtain a Firebase idToken via the browser loopback flow.
 * Resolves with the idToken, or rejects on timeout / error.
 */
export function obtainFirebaseIdToken(): Promise<IdTokenResult> {
  return new Promise<IdTokenResult>((resolve, reject) => {
    let settled = false;
    // Second delivery channel: a readline prompt where the user pastes the
    // login code shown in the browser (for remote/SSH/Codespaces, where the
    // browser cannot reach this machine's loopback). Undefined when stdin is
    // not a TTY (no interactive paste possible — loopback only).
    let rl: Interface | undefined;
    const hostedUrl = getLoginUrl();

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const method = req.method || 'GET';
      const url = req.url || '/';

      // CORS preflight for a cross-origin hosted page.
      if (method === 'OPTIONS') {
        res.writeHead(204, corsHeaders());
        res.end();
        return;
      }

      // idToken delivery: POST /callback { idToken } (also accept GET ?idToken=).
      if (url.startsWith('/callback')) {
        let idToken: string | undefined;
        if (method === 'POST') {
          try {
            const body = await readBody(req);
            const payload = JSON.parse(body) as CallbackPayload;
            idToken = typeof payload.idToken === 'string' ? payload.idToken : undefined;
          } catch {
            /* fall through to error below */
          }
        } else {
          const q = new URL(url, `http://127.0.0.1:${LOGIN_CALLBACK_PORT}`).searchParams;
          idToken = q.get('idToken') ?? undefined;
        }

        if (idToken) {
          res.writeHead(200, { 'Content-Type': 'application/json', ...corsHeaders() });
          res.end(JSON.stringify({ success: true }));
          finish(idToken);
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json', ...corsHeaders() });
          res.end(JSON.stringify({ success: false, error: 'missing idToken' }));
        }
        return;
      }

      // Embedded login page (only when no hosted URL is configured).
      if (!hostedUrl && (url === '/' || url.startsWith('/?'))) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderLoginPage());
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });

    const callbackBase = `http://127.0.0.1:${LOGIN_CALLBACK_PORT}`;
    const timer = setTimeout(() => {
      fail(new Error('Login timed out — no idToken received from the browser.'));
    }, LOGIN_TIMEOUT_MS);

    function cleanup(): void {
      clearTimeout(timer);
      server.close();
      if (rl) {
        rl.close();
        rl = undefined;
        // The CLI sets process.exitCode rather than calling process.exit(), so
        // a readline-held stdin would keep the event loop alive and hang after
        // a successful login. Release it explicitly.
        process.stdin.pause();
      }
    }
    function finish(idToken: string): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ idToken });
    }
    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        fail(new Error(`Port ${LOGIN_CALLBACK_PORT} is in use — close the other login and retry.`));
      } else {
        fail(err);
      }
    });

    server.listen(LOGIN_CALLBACK_PORT, '127.0.0.1', () => {
      // Embedded page is opened on `localhost` (Firebase's default-authorized
      // domain for signInWithPopup); it posts same-origin to a relative /callback.
      // A hosted page is cross-origin and receives the loopback callback target
      // (CORS-enabled above).
      const embeddedUrl = `http://localhost:${LOGIN_CALLBACK_PORT}/`;
      const target = hostedUrl
        ? `${hostedUrl}${hostedUrl.includes('?') ? '&' : '?'}redirect_uri=${encodeURIComponent(callbackBase + '/callback')}`
        : embeddedUrl;
      verboseLog(`Login server on ${callbackBase}; sign-in URL ${target}`);
      // Print the sign-in URL once (no browser auto-open: it fails silently in
      // headless/remote shells and the URL is all the user needs).
      console.log(dim('To sign in, open this URL in your browser:'));
      console.log('  ' + cyan(target));
      console.log('');
      console.log(dim('After signing in, this terminal continues automatically.'));

      // Dual channel: also accept the login code pasted on stdin, so a remote
      // machine (SSH/Codespaces) — where the browser can't reach this loopback —
      // can still complete login. Whichever channel delivers first wins.
      if (process.stdin.isTTY) {
        const promptText = dim(
          'Remote (SSH/Codespaces)? Paste the code from the browser here and press Enter: ',
        );
        rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.setPrompt(promptText);
        rl.on('line', (line: string) => {
          if (settled) return;
          const token = line.trim();
          if (isJwtFormat(token)) {
            finish(token);
          } else {
            console.log(dim('That code does not look valid. Please paste it again:'));
            rl?.prompt();
          }
        });
        rl.prompt();
      }
    });
  });
}

/**
 * Render the embedded login page. Loads the Firebase Web SDK from the gstatic
 * CDN (SDK runs in the browser only — never bundled in this CLI) and posts the
 * resulting idToken to the loopback /callback.
 */
function renderLoginPage(): string {
  const cfg = getFirebaseConfig();
  const cfgJson = JSON.stringify(cfg);
  // Same-origin relative callback (page is served from this loopback server).
  const callback = '/callback';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>IST Login</title>
<style>
  body { font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #0b0d12; color: #e6e6e6; }
  .card { text-align: center; padding: 2.5rem 3rem; border: 1px solid #222; border-radius: 12px; background: #12151c; }
  button { font-size: 1rem; padding: 0.7rem 1.4rem; border-radius: 8px; border: 0; cursor: pointer; background: #4285f4; color: #fff; }
  button:disabled { opacity: 0.6; cursor: default; }
  .msg { margin-top: 1rem; font-size: 0.9rem; color: #9aa0a6; min-height: 1.2em; }
</style>
</head>
<body>
  <div class="card">
    <h2>Sign in to IST</h2>
    <button id="signin">Sign in with Google</button>
    <div class="msg" id="msg"></div>
  </div>
  <script type="module">
    import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
    import { getAuth, GoogleAuthProvider, signInWithPopup } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';

    const firebaseConfig = ${cfgJson};
    const app = initializeApp(firebaseConfig);
    const auth = getAuth(app);
    const provider = new GoogleAuthProvider();
    const msg = document.getElementById('msg');
    const btn = document.getElementById('signin');

    btn.addEventListener('click', async () => {
      btn.disabled = true;
      msg.textContent = 'Opening Google sign-in...';
      try {
        const result = await signInWithPopup(auth, provider);
        const idToken = await result.user.getIdToken();
        msg.textContent = 'Signing in to IST...';
        const res = await fetch('${callback}', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken }),
        });
        if (!res.ok) throw new Error('callback failed: ' + res.status);
        msg.textContent = 'Success! You can close this tab and return to the terminal.';
      } catch (err) {
        btn.disabled = false;
        msg.textContent = 'Sign-in failed: ' + (err && err.message ? err.message : err);
      }
    });
  </script>
</body>
</html>`;
}
