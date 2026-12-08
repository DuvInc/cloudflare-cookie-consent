import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeConsent } from './helpers/site.mjs';

const run = (script, ...args) =>
  spawnSync(process.execPath, [new URL(`../scripts/${script}`, import.meta.url).pathname, ...args], { encoding: 'utf8' });

function dist(files) {
  const dir = mkdtempSync(join(tmpdir(), 'consent-dist-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test('check-consent: a known third party with no data-consent fails the build', () => {
  const dir = dist({ 'index.html': '<html><body><script>posthog.init("key")</script></body></html>' });
  try {
    const r = run('check-consent.mjs', dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /PostHog/);
    assert.match(r.stderr, /data-consent="analytics"/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-consent: the same snippet, marked, passes', () => {
  const dir = dist({
    'index.html': '<html><body><script data-consent="analytics">posthog.init("key")</script></body></html>',
    'deep/page.html': '<html><body><noscript data-consent="marketing"><img src="https://px.ads.linkedin.com/x"></noscript></body></html>',
  });
  try {
    const r = run('check-consent.mjs', dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /2 page/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-consent: an empty directory is a failure, not a green check', () => {
  const dir = dist({ 'notes.txt': 'nothing here' });
  try {
    assert.equal(run('check-consent.mjs', dir).status, 1);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-consent: --markers adds your own signature', () => {
  const dir = dist({ 'index.html': '<html><body><script src="https://cdn.example-tool.test/t.js"></script></body></html>' });
  const markers = join(dir, 'markers.json');
  writeFileSync(markers, JSON.stringify([{ pattern: 'example-tool\\.test', name: 'Example Tool', category: 'analytics' }]));
  try {
    assert.equal(run('check-consent.mjs', dir).status, 0, 'unknown without the marker');
    const r = run('check-consent.mjs', dir, '--markers', markers);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Example Tool/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

/* A real HTTP server around the engine, playing the part of the Worker plus the
 * asset layer. It lets the live check run end to end with no network. */
const PAGE = `<!doctype html><html lang="en"><head><title>t</title></head><body>
<script data-consent="analytics">window.a=1</script>
<noscript data-consent="marketing"><img src="https://px.example.test/p.gif"></noscript>
</body></html>`;

function serve({ usePageRequest = true, keepValidators = false, page = PAGE } = {}) {
  const consent = makeConsent();
  const server = createServer(async (req, res) => {
    const request = new Request('http://localhost' + req.url, { headers: req.headers });
    const forAssets = usePageRequest ? consent.pageRequest(request) : request;
    // The asset layer: it answers 304 to a conditional request, like the real one.
    const missing = req.url.startsWith('/__consent-check');
    const asset = forAssets.headers.has('if-none-match')
      ? new Response(null, { status: 304 })
      : new Response(page, { status: missing ? 404 : 200, headers: { 'content-type': 'text/html', etag: '"v1"', 'last-modified': 'Wed, 01 Jan 2031 00:00:00 GMT' } });
    let out = asset.status === 304 ? asset : consent.applyConsent(request, asset);
    if (keepValidators && out.status === 200) {
      const h = new Headers(out.headers);
      h.set('etag', '"v1"');
      out = new Response(out.body, { status: 200, headers: h });
    }
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

const runAsync = (script, ...args) =>
  new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) =>
      execFile(process.execPath, [new URL(`../scripts/${script}`, import.meta.url).pathname, ...args], (error, stdout, stderr) =>
        resolve({ status: error ? error.code : 0, stdout, stderr }),
      ),
    );
  });

test('check-consent-live: a correct Worker passes every check', async () => {
  const { server, url } = await serve();
  try {
    const r = await runAsync('check-consent-live.mjs', url, '--expect-blocked', '2');
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /0 failed/);
  } finally {
    server.close();
  }
});

test('check-consent-live: forgetting pageRequest (a 304 resurrects trackers) is caught', async () => {
  const { server, url } = await serve({ usePageRequest: false });
  try {
    const r = await runAsync('check-consent-live.mjs', url);
    assert.equal(r.status, 1, 'a 304 on a conditional request must fail the check');
    assert.match(r.stdout, /conditional request/);
  } finally {
    server.close();
  }
});

test('check-consent-live: a leaked ETag is caught', async () => {
  const { server, url } = await serve({ keepValidators: true });
  try {
    const r = await runAsync('check-consent-live.mjs', url);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /no ETag/);
  } finally {
    server.close();
  }
});

test('check-consent-live: a pinned count that no longer matches is caught', async () => {
  const { server, url } = await serve();
  try {
    assert.equal((await runAsync('check-consent-live.mjs', url, '--expect-blocked', '5')).status, 1);
  } finally {
    server.close();
  }
});

test('check-consent-live: nothing to block is a failure unless --allow-empty', async () => {
  // A page that lost its trackers, a Worker that stopped running, or a base URL
  // serving another site all look like this, and look like success if empty is allowed.
  const { server, url } = await serve({ page: '<!doctype html><html lang="en"><head></head><body><p>clean</p></body></html>' });
  try {
    const strict = await runAsync('check-consent-live.mjs', url);
    assert.equal(strict.status, 1);
    assert.match(strict.stdout, /nothing to block is a failure/);
    assert.equal((await runAsync('check-consent-live.mjs', url, '--allow-empty')).status, 0);
  } finally {
    server.close();
  }
});

/* ---- check-consent-wiring ---- */

const site = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'consent-site-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
};
const WRANGLER_OK = `{
  // the proof log of every site
  "d1_databases": [
    { "binding": "DB", "database_name": "duv-consent", "database_id": "11111111-1111-1111-1111-111111111111", },
  ],
}`;
const PKG_OK = JSON.stringify({ dependencies: { 'cloudflare-cookie-consent': 'git+https://github.com/DuvInc/cloudflare-cookie-consent.git#0123456789abcdef0123456789abcdef01234567' } });
const wiring = (dir, ...extra) => run('check-consent-wiring.mjs', '--root', dir, '--package', join(dir, 'package.json'), '--wrangler', join(dir, 'wrangler.jsonc'), ...extra);

test('check-wiring: a site bound to the shared database, importing the engine, passes', () => {
  const dir = site({ 'wrangler.jsonc': WRANGLER_OK, 'package.json': PKG_OK, 'worker/index.ts': "import { createConsent } from 'cloudflare-cookie-consent';" });
  try {
    const r = wiring(dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-wiring: a production site with no proof-log binding fails', () => {
  const dir = site({ 'wrangler.jsonc': '{ "name": "site", "d1_databases": [ { "binding": "OTHER", "database_name": "other", "database_id": "x" } ] }', 'package.json': PKG_OK });
  try {
    const r = wiring(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no D1 binding named DB or CONSENT_DB on database "duv-consent"/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-wiring: a site helper that happens to be called withConsent is not a copy', () => {
  const dir = site({ 'wrangler.jsonc': WRANGLER_OK, 'package.json': PKG_OK, 'src/server.ts': 'function withConsent(request: Request, response: Response) { return response; }' });
  try {
    assert.equal(wiring(dir).status, 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-wiring: a cloudflare.config.ts (cf CLI) bound to the shared database passes, and one without fails', () => {
  const config = (binding) => `export default () => ({ worker: { name: "site", env: { ${binding} } } });\n`;
  const ok = site({ 'cloudflare.config.ts': config('DB: { type: "d1", name: "duv-consent", id: "11111111-1111-1111-1111-111111111111" }'), 'package.json': PKG_OK });
  const bad = site({ 'cloudflare.config.ts': config('OTHER: { type: "d1", name: "other", id: "x" }'), 'package.json': PKG_OK });
  try {
    const pass = run('check-consent-wiring.mjs', '--root', ok, '--package', join(ok, 'package.json'), '--wrangler', join(ok, 'cloudflare.config.ts'));
    assert.equal(pass.status, 0, pass.stderr);
    const fail = run('check-consent-wiring.mjs', '--root', bad, '--package', join(bad, 'package.json'), '--wrangler', join(bad, 'cloudflare.config.ts'));
    assert.equal(fail.status, 1);
    assert.match(fail.stderr, /no D1 binding named DB or CONSENT_DB on database "duv-consent"/);
  } finally {
    rmSync(ok, { recursive: true });
    rmSync(bad, { recursive: true });
  }
});

test('check-wiring: the app binding CONSENT_DB counts (its DB is the product database)', () => {
  const dir = site({
    'wrangler.jsonc': '{ "d1_databases": [ { "binding": "DB", "database_name": "product", "database_id": "a" }, { "binding": "CONSENT_DB", "database_name": "duv-consent", "database_id": "b" } ] }',
    'package.json': PKG_OK,
  });
  try {
    assert.equal(wiring(dir).status, 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-wiring: a local copy of the engine fails, whatever it is called', () => {
  const dir = site({
    'wrangler.jsonc': WRANGLER_OK,
    'package.json': PKG_OK,
    'worker/consent/service.ts': "console.error(JSON.stringify({ event: 'consent-proof-write-failed' }));",
    'node_modules/cloudflare-cookie-consent/src/service.ts': "console.error('consent-proof-write-failed');",
  });
  try {
    const r = wiring(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /worker\/consent\/service\.ts: a local copy of the consent engine/);
    // A second folder outside the app (a monorepo's shared/) is scanned too.
    const shared = site({ 'consent/service.ts': "console.error('consent-proof-write-failed');" });
    try {
      assert.match(wiring(dir, '--root', shared).stderr, /service\.ts: a local copy/);
    } finally {
      rmSync(shared, { recursive: true });
    }
    assert.doesNotMatch(r.stderr, /node_modules/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('check-wiring: the engine must be a dependency, pinned to a tag or a commit', () => {
  const missing = site({ 'wrangler.jsonc': WRANGLER_OK, 'package.json': '{}' });
  const branch = site({ 'wrangler.jsonc': WRANGLER_OK, 'package.json': JSON.stringify({ dependencies: { 'cloudflare-cookie-consent': 'github:DuvInc/cloudflare-cookie-consent#main' } }) });
  const tag = site({ 'wrangler.jsonc': WRANGLER_OK, 'package.json': JSON.stringify({ dependencies: { 'cloudflare-cookie-consent': 'github:DuvInc/cloudflare-cookie-consent#v0.2.0' } }) });
  try {
    assert.match(wiring(missing).stderr, /is not a dependency/);
    assert.match(wiring(branch).stderr, /pinned to a tag or a commit/);
    assert.equal(wiring(tag).status, 0);
  } finally {
    for (const d of [missing, branch, tag]) rmSync(d, { recursive: true });
  }
});

test('dist/ is what src/ builds to, and it imports only .js files', () => {
  // Sites load dist/. A src/ change without a rebuilt dist/ would ship the old engine.
  const r = run('build.mjs', '--check');
  assert.equal(r.status, 0, r.stderr);
});

test('the published entry points load as plain JavaScript, from a path Node will not strip types in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'consent-pkg-'));
  try {
    const pkg = join(dir, 'node_modules', 'cloudflare-cookie-consent');
    mkdirSync(pkg, { recursive: true });
    const { cpSync } = await import('node:fs');
    for (const entry of ['dist', 'package.json']) cpSync(new URL(`../${entry}`, import.meta.url).pathname, join(pkg, entry), { recursive: true });
    writeFileSync(join(dir, 'probe.mjs'), "import * as m from 'cloudflare-cookie-consent'; console.log(['createConsent','purgeConsentLog','newReference','RUNTIME'].every((k) => k in m));");
    const r = spawnSync(process.execPath, [join(dir, 'probe.mjs')], { encoding: 'utf8' });
    assert.equal(r.stdout.trim(), 'true', r.stderr);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
