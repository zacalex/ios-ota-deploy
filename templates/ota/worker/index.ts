interface ChunkInfo {
  name: string;
  offset: number;
  size: number;
}

interface BuildMeta {
  buildId: string;
  displayName: string;
  version: string;
  build: string;
  badgeLabel: string;
  publishTime: string;
  ipaName: string;
  ipaBytes: number;
  ipaSizeLabel: string;
  hasIcon: boolean;
  chunked: boolean;
  chunks: ChunkInfo[];
}

interface Env {
  ASSETS: Fetcher;
  OTA_PASSCODE: string;
  OTA_SIGNING_SECRET: string;
}

const SESSION_COOKIE_NAME = 'ota_sess';
const SESSION_TTL_SECONDS = 900; // 15 minutes for Safari page session
const TICKET_TTL_SECONDS = 600; // 10 minutes for cookie-less installd tickets
const MAX_TICKET_WINDOW_SECONDS = 900; // reject tickets claiming >15m in the future
const TOKEN_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, max-age=0',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

const HTML_CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const encoder = new TextEncoder();

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function hexFromBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function bytesFromHex(hex: string): Uint8Array | null {
  if (!HEX64_RE.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const subtle = crypto.subtle as unknown as {
    timingSafeEqual?: (x: BufferSource, y: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function hmacBytes(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(sig);
}

async function hmacHex(secret: string, message: string): Promise<string> {
  return hexFromBytes(await hmacBytes(secret, message));
}

async function verifyPasscode(input: string, expected: string, signingSecret: string): Promise<boolean> {
  const a = await hmacBytes(signingSecret, `passcode|${input.trim()}`);
  const b = await hmacBytes(signingSecret, `passcode|${expected.trim()}`);
  return constantTimeEqualBytes(a, b);
}

async function verifyTicket(
  signingSecret: string,
  payload: string,
  expStr: string | null,
  sigHex: string | null,
  nowSec: number
): Promise<boolean> {
  if (!expStr || !sigHex || !/^\d+$/.test(expStr)) return false;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp)) return false;
  if (exp < nowSec || exp > nowSec + MAX_TICKET_WINDOW_SECONDS) return false;
  const provided = bytesFromHex(sigHex);
  if (!provided) return false;
  const expected = await hmacBytes(signingSecret, `${payload}|${exp}`);
  return constantTimeEqualBytes(expected, provided);
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  const parts = header.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

async function isSessionValid(
  request: Request,
  token: string,
  buildId: string,
  signingSecret: string,
  nowSec: number
): Promise<boolean> {
  const raw = getCookie(request, SESSION_COOKIE_NAME);
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const expStr = raw.slice(0, dot);
  const sigHex = raw.slice(dot + 1);
  return verifyTicket(signingSecret, `session|${token}|${buildId}`, expStr, sigHex, nowSec);
}

function textResponse(body: string, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      ...BASE_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function htmlResponse(html: string, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': HTML_CSP,
      ...BASE_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

const SHARED_STYLES = `
  :root {
    color-scheme: light dark;
    --bg: #f7f6f2;
    --card: #ffffff;
    --ink: #161616;
    --muted: #5c5c57;
    --line: rgba(22, 22, 22, 0.14);
    --btn-bg: #161616;
    --btn-ink: #ffffff;
    --accent: #29784f;
    --err: #b42318;
    --err-bg: rgba(180, 35, 24, 0.08);
    --input-bg: #fafaf8;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111316;
      --card: #1b1e22;
      --ink: #f2f2ed;
      --muted: #abafb8;
      --line: rgba(255, 255, 255, 0.14);
      --btn-bg: #f2f2ed;
      --btn-ink: #111316;
      --accent: #3ea36d;
      --err: #f97066;
      --err-bg: rgba(249, 112, 102, 0.14);
      --input-bg: #121519;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: var(--bg);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  }
  .card {
    width: 100%;
    max-width: 400px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 24px;
    text-align: center;
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.10);
  }
  .icon {
    width: 76px;
    height: 76px;
    border-radius: 18px;
    border: 1px solid var(--line);
    margin-bottom: 12px;
  }
  .eyebrow {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--muted);
    margin: 0 0 4px;
  }
  h1 {
    font-family: ui-serif, Georgia, serif;
    font-size: 26px;
    margin: 0 0 6px;
  }
  .meta {
    font-size: 13px;
    color: var(--muted);
    margin: 0 0 18px;
    line-height: 1.45;
  }
  .btn {
    display: block;
    width: 100%;
    padding: 14px 16px;
    border: 0;
    border-radius: 10px;
    background: var(--btn-bg);
    color: var(--btn-ink);
    text-decoration: none;
    font-weight: 700;
    font-size: 15px;
    cursor: pointer;
    margin-bottom: 12px;
  }
  .btn-secondary {
    display: inline-block;
    padding: 8px 14px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .field {
    width: 100%;
    padding: 13px 14px;
    border-radius: 10px;
    border: 1px solid var(--line);
    background: var(--input-bg);
    color: var(--ink);
    font-size: 16px;
    text-align: center;
    letter-spacing: 0.14em;
    margin-bottom: 12px;
  }
  .error {
    margin: 0 0 12px;
    padding: 9px 12px;
    border-radius: 8px;
    background: var(--err-bg);
    color: var(--err);
    font-size: 13px;
    font-weight: 600;
  }
  .badge {
    display: inline-block;
    font-size: 11px;
    font-weight: 600;
    color: var(--accent);
    margin-bottom: 14px;
  }
  .steps {
    text-align: left;
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.55;
    border-top: 1px solid var(--line);
    padding-top: 14px;
    margin: 0 0 16px;
  }
  .steps ol {
    margin: 6px 0 0;
    padding-left: 18px;
  }
  .qr-wrap {
    border-top: 1px solid var(--line);
    padding-top: 14px;
  }
  .qr {
    width: 148px;
    height: 148px;
    border-radius: 8px;
    background: #fff;
    padding: 4px;
  }
  .foot {
    font-size: 11px;
    color: var(--muted);
    margin: 12px 0 0;
    line-height: 1.45;
  }
`;

function renderLockPage(token: string, meta: BuildMeta, errorMessage?: string): string {
  const errHtml = errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(meta.displayName)} — Protected Build</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="card">
    <p class="eyebrow">Protected Development Build</p>
    <h1>${escapeHtml(meta.displayName)}</h1>
    <p class="meta">Version ${escapeHtml(meta.version)} (Build ${escapeHtml(meta.build)})<br>Enter passcode to unlock download ticket</p>
    ${errHtml}
    <form method="post" action="/${token}/unlock" autocomplete="off">
      <input class="field" type="password" name="passcode" placeholder="Passcode" required autofocus>
      <button class="btn" type="submit">Unlock Install Page</button>
    </form>
    <p class="foot">Protected by HMAC-SHA256 short-lived tickets.<br>No app binaries are served without unlocking.</p>
  </main>
</body>
</html>`;
}

function renderInstallPage(
  token: string,
  meta: BuildMeta,
  opts: {
    itmsUrl: string;
    iconUrl: string | null;
    qrUrl: string;
    chunkNote: string;
  }
): string {
  const iconHtml = opts.iconUrl
    ? `<img class="icon" src="${escapeHtml(opts.iconUrl)}" alt="${escapeHtml(meta.displayName)} icon">`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(meta.displayName)} — Private iPhone Install</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="card">
    ${iconHtml}
    <p class="eyebrow">Private Development Build</p>
    <h1>${escapeHtml(meta.displayName)}</h1>
    <p class="meta">Version ${escapeHtml(meta.version)} (Build ${escapeHtml(meta.build)}) · ${escapeHtml(meta.ipaSizeLabel)}<br>${escapeHtml(meta.publishTime)}</p>
    <a class="btn" href="${escapeHtml(opts.itmsUrl)}">Install on iPhone</a>
    <div class="badge">${escapeHtml(meta.badgeLabel)} · ${escapeHtml(opts.chunkNote)}</div>
    <section class="steps">
      <strong>Install steps:</strong>
      <ol>
        <li>Open this page in <strong>Safari</strong> on your registered iPhone.</li>
        <li>Tap <strong>Install on iPhone</strong> above (ticket valid for 10 min).</li>
        <li>Tap <strong>Install</strong> in the system prompt and check your Home Screen.</li>
      </ol>
    </section>
    <section class="qr-wrap">
      <p class="eyebrow" style="margin-bottom:8px;">Scan from iPhone Camera</p>
      <img class="qr" src="${escapeHtml(opts.qrUrl)}" alt="QR code for ${escapeHtml(meta.displayName)}">
    </section>
    <form method="post" action="/${token}/lock" style="margin-top:14px;">
      <button class="btn-secondary" type="submit">Lock Session</button>
    </form>
    <p class="foot">Developer Mode must be enabled on the target iPhone.</p>
  </main>
</body>
</html>`;
}

type ByteRangeResult =
  | { kind: 'none' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'invalid' };

function parseByteRange(rangeHeader: string | null, totalBytes: number): ByteRangeResult {
  if (!rangeHeader) return { kind: 'none' };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'invalid' };
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return { kind: 'invalid' }; // single byte range only
  const dash = spec.indexOf('-');
  if (dash === -1) return { kind: 'invalid' };
  const startPart = spec.slice(0, dash).trim();
  const endPart = spec.slice(dash + 1).trim();

  if (totalBytes <= 0) return { kind: 'invalid' };

  if (startPart === '') {
    // Suffix byte-range: bytes=-N
    if (!/^\d+$/.test(endPart)) return { kind: 'invalid' };
    const suffixLen = Number(endPart);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { kind: 'invalid' };
    const start = Math.max(0, totalBytes - suffixLen);
    return { kind: 'range', start, end: totalBytes - 1 };
  }

  if (!/^\d+$/.test(startPart)) return { kind: 'invalid' };
  const start = Number(startPart);
  if (!Number.isSafeInteger(start) || start >= totalBytes) return { kind: 'invalid' };

  if (endPart === '') {
    return { kind: 'range', start, end: totalBytes - 1 };
  }
  if (!/^\d+$/.test(endPart)) return { kind: 'invalid' };
  const endRaw = Number(endPart);
  if (!Number.isSafeInteger(endRaw) || endRaw < start) return { kind: 'invalid' };
  return { kind: 'range', start, end: Math.min(endRaw, totalBytes - 1) };
}

async function streamChunkSlice(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  sliceStart: number,
  sliceEndExclusive: number,
  writer: WritableStreamDefaultWriter<Uint8Array>
): Promise<void> {
  let cursor = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const chunkEnd = cursor + value.byteLength;
      if (chunkEnd <= sliceStart) {
        cursor = chunkEnd;
        continue;
      }
      if (cursor >= sliceEndExclusive) {
        await reader.cancel();
        break;
      }

      const localStart = Math.max(0, sliceStart - cursor);
      const localEnd = Math.min(value.byteLength, sliceEndExclusive - cursor);
      if (localStart === 0 && localEnd === value.byteLength) {
        await writer.write(value);
      } else {
        await writer.write(value.subarray(localStart, localEnd));
      }
      cursor = chunkEnd;
      if (cursor >= sliceEndExclusive) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function fetchBuildMeta(env: Env, origin: string, token: string): Promise<BuildMeta | null> {
  const res = await env.ASSETS.fetch(new Request(`${origin}/${token}/build.json`, { method: 'GET' }));
  if (!res.ok) return null;
  try {
    const meta = (await res.json()) as BuildMeta;
    if (!meta || typeof meta.buildId !== 'string' || !Array.isArray(meta.chunks) || meta.chunks.length === 0) {
      return null;
    }
    return meta;
  } catch {
    return null;
  }
}

function isInternalFilename(name: string): boolean {
  return (
    name === 'build.json' ||
    name === 'manifest.template.plist' ||
    name === '_headers' ||
    name === '.assetsignore' ||
    name.includes('.part-')
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.OTA_PASSCODE || !env.OTA_SIGNING_SECRET) {
      return textResponse('OTA secrets are not configured.', 500);
    }

    const url = new URL(request.url);
    const segments = url.pathname.split('/');
    // Expect /<32-hex-token> or /<32-hex-token>/<rest>
    if (segments.length < 2 || !TOKEN_RE.test(segments[1])) {
      return textResponse('Not Found', 404);
    }

    const token = segments[1];
    const rest = segments.slice(2).join('/');

    if (segments.length === 2) {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return new Response(null, {
          status: 302,
          headers: {
            Location: `${url.origin}/${token}/`,
            ...BASE_SECURITY_HEADERS,
          },
        });
      }
      return textResponse('Method Not Allowed', 405);
    }

    // Block path traversal and direct access to internal assets before loading metadata
    if (rest.includes('..') || rest.includes('/') || isInternalFilename(rest)) {
      return textResponse('Not Found', 404);
    }

    const meta = await fetchBuildMeta(env, url.origin, token);
    if (!meta) {
      return textResponse('Not Found', 404);
    }

    const nowSec = Math.floor(Date.now() / 1000);

    // POST /<token>/unlock
    if (rest === 'unlock') {
      if (request.method !== 'POST') return textResponse('Method Not Allowed', 405);
      const originHeader = request.headers.get('Origin');
      if (originHeader && originHeader !== url.origin) {
        return textResponse('Forbidden', 403);
      }
      const formData = await request.formData();
      const passcodeValue = String(formData.get('passcode') ?? '');
      const ok = await verifyPasscode(passcodeValue, env.OTA_PASSCODE, env.OTA_SIGNING_SECRET);
      if (!ok) {
        return htmlResponse(renderLockPage(token, meta, 'Incorrect passcode.'), 401);
      }
      const exp = nowSec + SESSION_TTL_SECONDS;
      const sig = await hmacHex(env.OTA_SIGNING_SECRET, `session|${token}|${meta.buildId}|${exp}`);
      const cookie = `${SESSION_COOKIE_NAME}=${exp}.${sig}; HttpOnly; Secure; SameSite=Strict; Path=/${token}/; Max-Age=${SESSION_TTL_SECONDS}`;
      return new Response(null, {
        status: 303,
        headers: {
          Location: `/${token}/`,
          'Set-Cookie': cookie,
          ...BASE_SECURITY_HEADERS,
        },
      });
    }

    // POST /<token>/lock
    if (rest === 'lock') {
      if (request.method !== 'POST') return textResponse('Method Not Allowed', 405);
      const clearCookie = `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/${token}/; Max-Age=0`;
      return new Response(null, {
        status: 303,
        headers: {
          Location: `/${token}/`,
          'Set-Cookie': clearCookie,
          ...BASE_SECURITY_HEADERS,
        },
      });
    }

    // GET /<token>/
    if (rest === '') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return textResponse('Method Not Allowed', 405);
      }
      const unlocked = await isSessionValid(request, token, meta.buildId, env.OTA_SIGNING_SECRET, nowSec);
      if (!unlocked) {
        return htmlResponse(renderLockPage(token, meta), 200);
      }

      const exp = nowSec + TICKET_TTL_SECONDS;
      const manifestSig = await hmacHex(env.OTA_SIGNING_SECRET, `manifest|${token}|${meta.buildId}|${exp}`);
      const manifestUrl = `${url.origin}/${token}/manifest.plist?exp=${exp}&sig=${manifestSig}`;
      const itmsUrl = `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`;

      const qrSig = await hmacHex(env.OTA_SIGNING_SECRET, `asset|${token}|qr.png|${exp}`);
      const qrUrl = `./qr.png?exp=${exp}&sig=${qrSig}`;

      let iconUrl: string | null = null;
      if (meta.hasIcon) {
        const iconSig = await hmacHex(env.OTA_SIGNING_SECRET, `asset|${token}|icon-512.png|${exp}`);
        iconUrl = `./icon-512.png?exp=${exp}&sig=${iconSig}`;
      }

      const chunkNote = meta.chunked ? `${meta.chunks.length}×20 MiB streamed` : 'Single-file static';
      return htmlResponse(renderInstallPage(token, meta, { itmsUrl, iconUrl, qrUrl, chunkNote }), 200);
    }

    // GET / HEAD /<token>/manifest.plist?exp=<exp>&sig=<sig>
    if (rest === 'manifest.plist') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return textResponse('Method Not Allowed', 405);
      }
      const valid = await verifyTicket(
        env.OTA_SIGNING_SECRET,
        `manifest|${token}|${meta.buildId}`,
        url.searchParams.get('exp'),
        url.searchParams.get('sig'),
        nowSec
      );
      if (!valid) {
        return textResponse('Forbidden: invalid or expired install ticket.', 403);
      }

      const tplRes = await env.ASSETS.fetch(new Request(`${url.origin}/${token}/manifest.template.plist`, { method: 'GET' }));
      if (!tplRes.ok) {
        return textResponse('Manifest template not found.', 404);
      }

      const assetExp = nowSec + TICKET_TTL_SECONDS;
      const ipaSig = await hmacHex(env.OTA_SIGNING_SECRET, `asset|${token}|${meta.ipaName}|${assetExp}`);
      const icon57Sig = await hmacHex(env.OTA_SIGNING_SECRET, `asset|${token}|icon-57.png|${assetExp}`);
      const icon512Sig = await hmacHex(env.OTA_SIGNING_SECRET, `asset|${token}|icon-512.png|${assetExp}`);

      const appUrl = `${url.origin}/${token}/${meta.ipaName}?exp=${assetExp}&sig=${ipaSig}`;
      const icon57Url = `${url.origin}/${token}/icon-57.png?exp=${assetExp}&sig=${icon57Sig}`;
      const icon512Url = `${url.origin}/${token}/icon-512.png?exp=${assetExp}&sig=${icon512Sig}`;

      const template = await tplRes.text();
      const xml = template
        .replaceAll('__APP_URL__', escapeXml(appUrl))
        .replaceAll('__ICON_57_URL__', escapeXml(icon57Url))
        .replaceAll('__ICON_512_URL__', escapeXml(icon512Url));

      return new Response(request.method === 'HEAD' ? null : xml, {
        status: 200,
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Content-Length': String(encoder.encode(xml).byteLength),
          ...BASE_SECURITY_HEADERS,
        },
      });
    }

    // Signed static assets: icons, QR, and (single or multi-chunk) IPA
    const allowedAssets = new Set<string>([meta.ipaName, 'qr.png']);
    if (meta.hasIcon) {
      allowedAssets.add('icon-57.png');
      allowedAssets.add('icon-512.png');
    }
    if (!allowedAssets.has(rest)) {
      return textResponse('Not Found', 404);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return textResponse('Method Not Allowed', 405);
    }

    const valid = await verifyTicket(
      env.OTA_SIGNING_SECRET,
      `asset|${token}|${rest}`,
      url.searchParams.get('exp'),
      url.searchParams.get('sig'),
      nowSec
    );
    if (!valid) {
      return textResponse('Forbidden: invalid or expired asset ticket.', 403);
    }

    // PNG icons and QR
    if (rest !== meta.ipaName) {
      const assetRes = await env.ASSETS.fetch(new Request(`${url.origin}/${token}/${rest}`, { method: 'GET' }));
      if (!assetRes.ok) {
        return textResponse('Not Found', 404);
      }
      return new Response(request.method === 'HEAD' ? null : assetRes.body, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          ...BASE_SECURITY_HEADERS,
        },
      });
    }

    // IPA binary (single or multi-chunk) with HEAD + HTTP 206 Byte-Range streaming
    const totalBytes = meta.ipaBytes;
    const rangeResult = parseByteRange(request.headers.get('Range'), totalBytes);
    if (rangeResult.kind === 'invalid') {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${totalBytes}`,
          'Accept-Ranges': 'bytes',
          ...BASE_SECURITY_HEADERS,
        },
      });
    }

    const isPartial = rangeResult.kind === 'range';
    const rangeStart = isPartial ? rangeResult.start : 0;
    const rangeEnd = isPartial ? rangeResult.end : totalBytes - 1;
    const contentLength = rangeEnd - rangeStart + 1;

    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(contentLength),
      'Content-Disposition': `attachment; filename="${meta.ipaName}"`,
      ...BASE_SECURITY_HEADERS,
    };
    if (isPartial) {
      headers['Content-Range'] = `bytes ${rangeStart}-${rangeEnd}/${totalBytes}`;
    }

    if (request.method === 'HEAD') {
      return new Response(null, {
        status: isPartial ? 206 : 200,
        headers,
      });
    }

    const overlapping = meta.chunks.filter((chunk) => {
      const chunkEnd = chunk.offset + chunk.size - 1;
      return chunkEnd >= rangeStart && chunk.offset <= rangeEnd;
    });

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const pump = (async () => {
      const writer = writable.getWriter();
      try {
        for (const chunk of overlapping) {
          const chunkRes = await env.ASSETS.fetch(
            new Request(`${url.origin}/${token}/${chunk.name}`, { method: 'GET' })
          );
          if (!chunkRes.ok || !chunkRes.body) {
            throw new Error(`Missing chunk asset: ${chunk.name} (${chunkRes.status})`);
          }
          const sliceStart = Math.max(0, rangeStart - chunk.offset);
          const sliceEndExclusive = Math.min(chunk.size, rangeEnd - chunk.offset + 1);
          await streamChunkSlice(chunkRes.body.getReader(), sliceStart, sliceEndExclusive, writer);
        }
        await writer.close();
      } catch (err) {
        await writer.abort(err);
      }
    })();

    ctx.waitUntil(pump);

    return new Response(readable, {
      status: isPartial ? 206 : 200,
      headers,
    });
  },
};
