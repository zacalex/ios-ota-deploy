import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_TS = path.resolve(__dirname, '../worker/index.ts');

// Transpile TypeScript worker using Node 22+ native strip types via dynamic import
const { default: worker } = await import(WORKER_TS);

const TOKEN = '0123456789abcdef0123456789abcdef';
const ORIGIN = 'https://ota.example.com';
const PASSCODE = 'TestPass99';
const SIGNING_SECRET = 'a'.repeat(64);
const IPA_NAME = 'MyApp-b42-20261228010000.ipa';

// Build a deterministic 2500-byte binary split into 3 chunks (1000 + 900 + 600)
const FULL_IPA = crypto.randomBytes(2500);
const FULL_SHA256 = crypto.createHash('sha256').update(FULL_IPA).digest('hex');
const CHUNK_0 = FULL_IPA.subarray(0, 1000);
const CHUNK_1 = FULL_IPA.subarray(1000, 1900);
const CHUNK_2 = FULL_IPA.subarray(1900, 2500);

const BUILD_META = {
  buildId: '42-20261228010000',
  displayName: 'Test <App> & Co',
  version: '1.2.0',
  build: '42',
  badgeLabel: 'Signed Dev Build',
  publishTime: 'Dec 28, 2026 · 01:00 AM UTC',
  ipaName: IPA_NAME,
  ipaBytes: FULL_IPA.byteLength,
  ipaSizeLabel: '26.0 MB',
  hasIcon: true,
  chunked: true,
  chunks: [
    { name: `${IPA_NAME}.part-0000`, offset: 0, size: CHUNK_0.byteLength },
    { name: `${IPA_NAME}.part-0001`, offset: 1000, size: CHUNK_1.byteLength },
    { name: `${IPA_NAME}.part-0002`, offset: 1900, size: CHUNK_2.byteLength },
  ],
};

const MANIFEST_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key><string>software-package</string>
          <key>url</key><string>__APP_URL__</string>
        </dict>
        <dict>
          <key>kind</key><string>display-image</string>
          <key>url</key><string>__ICON_57_URL__</string>
        </dict>
        <dict>
          <key>kind</key><string>full-size-image</string>
          <key>url</key><string>__ICON_512_URL__</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key><string>com.example.MyApp</string>
        <key>bundle-version</key><string>1.2.0</string>
        <key>kind</key><string>software</string>
        <key>title</key><string>MyApp</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;

const FAKE_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const ASSETS_MAP = new Map([
  [`/${TOKEN}/build.json`, new TextEncoder().encode(JSON.stringify(BUILD_META))],
  [`/${TOKEN}/manifest.template.plist`, new TextEncoder().encode(MANIFEST_TEMPLATE)],
  [`/${TOKEN}/${IPA_NAME}.part-0000`, CHUNK_0],
  [`/${TOKEN}/${IPA_NAME}.part-0001`, CHUNK_1],
  [`/${TOKEN}/${IPA_NAME}.part-0002`, CHUNK_2],
  [`/${TOKEN}/icon-57.png`, FAKE_PNG],
  [`/${TOKEN}/icon-512.png`, FAKE_PNG],
  [`/${TOKEN}/qr.png`, FAKE_PNG],
]);

function makeEnv() {
  return {
    OTA_PASSCODE: PASSCODE,
    OTA_SIGNING_SECRET: SIGNING_SECRET,
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        const data = ASSETS_MAP.get(u.pathname);
        if (!data) return new Response('Not Found', { status: 404 });
        // Emit small sub-chunks to exercise mid-stream slicing across chunk boundaries
        const stream = new ReadableStream({
          start(controller) {
            for (let i = 0; i < data.byteLength; i += 256) {
              controller.enqueue(data.slice(i, i + 256));
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
    },
  };
}

function makeCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(p) {
      pending.push(p);
    },
  };
}

async function call(pathname, init = {}) {
  const env = makeEnv();
  const ctx = makeCtx();
  const res = await worker.fetch(new Request(`${ORIGIN}${pathname}`, init), env, ctx);
  const bytes = new Uint8Array(await res.arrayBuffer());
  await Promise.all(ctx.pending);
  return { res, bytes, text: new TextDecoder().decode(bytes) };
}

function sign(payload, exp) {
  return crypto.createHmac('sha256', SIGNING_SECRET).update(`${payload}|${exp}`).digest('hex');
}

test('root, invalid tokens, and internal assets return 404', async () => {
  for (const p of [
    '/',
    '/not-a-valid-token/',
    `/${'f'.repeat(32)}/`,
    `/${TOKEN}/build.json`,
    `/${TOKEN}/manifest.template.plist`,
    `/${TOKEN}/${IPA_NAME}.part-0000`,
    `/${TOKEN}/../build.json`,
  ]) {
    const { res } = await call(p);
    assert.equal(res.status, 404, `Expected 404 for ${p}, got ${res.status}`);
  }
});

test('locked landing page reveals zero install URLs and enforces passcode', async () => {
  const locked = await call(`/${TOKEN}/`);
  assert.equal(locked.res.status, 200);
  assert.match(locked.text, /Enter passcode to unlock/);
  assert.match(locked.text, /Test &lt;App&gt; &amp; Co/);
  assert.doesNotMatch(locked.text, /itms-services:\/\//);
  assert.doesNotMatch(locked.text, /manifest\.plist/);
  assert.doesNotMatch(locked.text, /\.ipa/);

  const badOrigin = await call(`/${TOKEN}/unlock`, {
    method: 'POST',
    headers: {
      Origin: 'https://evil.example.com',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: `passcode=${PASSCODE}`,
  });
  assert.equal(badOrigin.res.status, 403);

  const wrong = await call(`/${TOKEN}/unlock`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'passcode=wrong',
  });
  assert.equal(wrong.res.status, 401);
  assert.match(wrong.text, /Incorrect passcode/);
  assert.doesNotMatch(wrong.text, /itms-services:\/\//);

  const unlock = await call(`/${TOKEN}/unlock`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: `passcode=${PASSCODE}`,
  });
  assert.equal(unlock.res.status, 303);
  const setCookie = unlock.res.headers.get('Set-Cookie') ?? '';
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);

  const cookiePair = setCookie.split(';')[0];
  const unlocked = await call(`/${TOKEN}/`, {
    headers: { Cookie: cookiePair },
  });
  assert.equal(unlocked.res.status, 200);
  assert.match(unlocked.text, /itms-services:\/\/\?action=download-manifest&amp;url=/);
  assert.match(unlocked.text, /3×20 MiB streamed/);
});

test('cookie-less manifest.plist verifies HMAC, rejects tampering/expiry, and passes plutil -lint', async () => {
  const noTicket = await call(`/${TOKEN}/manifest.plist`);
  assert.equal(noTicket.res.status, 403);

  const now = Math.floor(Date.now() / 1000);
  const expired = now - 5;
  const expiredSig = sign(`manifest|${TOKEN}|${BUILD_META.buildId}`, expired);
  const expiredRes = await call(`/${TOKEN}/manifest.plist?exp=${expired}&sig=${expiredSig}`);
  assert.equal(expiredRes.res.status, 403);

  const exp = now + 600;
  const sig = sign(`manifest|${TOKEN}|${BUILD_META.buildId}`, exp);
  const badSig = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
  const tamperedRes = await call(`/${TOKEN}/manifest.plist?exp=${exp}&sig=${badSig}`);
  assert.equal(tamperedRes.res.status, 403);

  const ok = await call(`/${TOKEN}/manifest.plist?exp=${exp}&sig=${sig}`);
  assert.equal(ok.res.status, 200);
  assert.equal(ok.res.headers.get('Content-Type'), 'application/xml; charset=utf-8');
  assert.match(ok.text, /&amp;sig=/);

  if (process.platform === 'darwin') {
    const tmpPlist = path.join(os.tmpdir(), `ota-test-${Date.now()}.plist`);
    fs.writeFileSync(tmpPlist, ok.text);
    try {
      execFileSync('plutil', ['-lint', tmpPlist]);
    } finally {
      fs.unlinkSync(tmpPlist);
    }
  }
});

test('multi-chunk IPA supports HEAD, full GET, single-chunk, cross-chunk, suffix, and invalid Range', async () => {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 600;
  const sig = sign(`asset|${TOKEN}|${IPA_NAME}`, exp);
  const ipaPath = `/${TOKEN}/${IPA_NAME}?exp=${exp}&sig=${sig}`;

  // Unsigned IPA rejected
  assert.equal((await call(`/${TOKEN}/${IPA_NAME}`)).res.status, 403);

  // HEAD
  const head = await call(ipaPath, { method: 'HEAD' });
  assert.equal(head.res.status, 200);
  assert.equal(head.res.headers.get('Content-Length'), String(FULL_IPA.byteLength));
  assert.equal(head.res.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(head.bytes.byteLength, 0);

  // Full GET bit-for-bit SHA-256
  const full = await call(ipaPath);
  assert.equal(full.res.status, 200);
  assert.equal(full.bytes.byteLength, FULL_IPA.byteLength);
  assert.equal(crypto.createHash('sha256').update(full.bytes).digest('hex'), FULL_SHA256);

  // Single-chunk Range inside chunk 0
  const r1 = await call(ipaPath, { headers: { Range: 'bytes=100-599' } });
  assert.equal(r1.res.status, 206);
  assert.equal(r1.res.headers.get('Content-Range'), `bytes 100-599/${FULL_IPA.byteLength}`);
  assert.deepEqual(Buffer.from(r1.bytes), FULL_IPA.subarray(100, 600));

  // Cross-chunk Range spanning chunks 0, 1, and 2
  const r2 = await call(ipaPath, { headers: { Range: 'bytes=850-2150' } });
  assert.equal(r2.res.status, 206);
  assert.equal(r2.res.headers.get('Content-Range'), `bytes 850-2150/${FULL_IPA.byteLength}`);
  assert.equal(r2.res.headers.get('Content-Length'), '1301');
  assert.deepEqual(Buffer.from(r2.bytes), FULL_IPA.subarray(850, 2151));

  // Suffix Range spanning chunk 1 tail + chunk 2
  const r3 = await call(ipaPath, { headers: { Range: 'bytes=-750' } });
  assert.equal(r3.res.status, 206);
  assert.equal(r3.res.headers.get('Content-Range'), `bytes 1750-2499/${FULL_IPA.byteLength}`);
  assert.deepEqual(Buffer.from(r3.bytes), FULL_IPA.subarray(1750, 2500));

  // Invalid Range -> 416
  const r4 = await call(ipaPath, { headers: { Range: 'bytes=5000-6000' } });
  assert.equal(r4.res.status, 416);
  assert.equal(r4.res.headers.get('Content-Range'), `bytes */${FULL_IPA.byteLength}`);
});
