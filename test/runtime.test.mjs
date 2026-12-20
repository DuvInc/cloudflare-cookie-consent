import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIME, RUNTIME_SOURCE } from '../src/runtime.ts';
import { bannerHtml } from '../src/ui.ts';
import { blockedScripts, cookieFor, makeConsent, render } from './helpers/site.mjs';
import { COPY_EN, DEFAULT_THEME } from '../src/config.ts';

test('the runtime source has no backslash, backtick or dollar-brace', () => {
  // It lives in a template literal: a backslash is swallowed, so a regex escape
  // once shipped as the bare letter and silently matched nothing.
  assert.ok(!RUNTIME_SOURCE.includes('\\'));
  assert.ok(!RUNTIME_SOURCE.includes('${'));
  assert.ok(!RUNTIME_SOURCE.includes('`'));
});

test('the shipped runtime is valid JavaScript and cannot end its own <script>', () => {
  assert.doesNotThrow(() => new Function(RUNTIME));
  assert.ok(!/<\/script/i.test(RUNTIME), 'a </script> inside would end the inline tag early');
});

test('comments are stripped from what ships, and it stays small', () => {
  assert.ok(!RUNTIME.includes('/*'));
  assert.ok(RUNTIME.length < RUNTIME_SOURCE.length / 1.5);
  assert.ok(RUNTIME.length < 8 * 1024);
});

test('it talks to the two routes the Worker serves, and exposes the client bridge', () => {
  assert.match(RUNTIME, /\/api\/consent'/);
  assert.match(RUNTIME, /\/api\/consent\/banner\?locale=/);
  assert.match(RUNTIME, /window\.cookieConsent=/);
  assert.match(RUNTIME, /'cookie-consent'/);
  assert.match(RUNTIME, /cc-preferences/);
});

test('a withdrawal reloads the page, a grant does not', () => {
  assert.match(RUNTIME, /if\(lost\.length\)location\.reload\(\)/);
});

/**
 * The real runtime against the few DOM calls it makes. `document.cookie` writes
 * into `jar`, the cookies the next request would carry.
 */
function page({ granted = ['essential'], consent = null, jar = new Map(), cookieDomain } = {}) {
  const calls = [];
  const events = [];
  const cookieWrites = [];
  let reloads = 0;
  let onClick;
  const box = { value: 'analytics', disabled: false, checked: false };
  const root = {
    hidden: false,
    addEventListener: (type, fn) => { if (type === 'click') onClick = fn; },
    querySelector: () => null,
    querySelectorAll: () => [box],
  };
  const context = {
    document: {
      get cookie() { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); },
      set cookie(line) {
        cookieWrites.push(line);
        const [name, value] = line.split(';')[0].split('=');
        if (/Max-Age=0/.test(line)) jar.delete(name); else jar.set(name, value);
      },
      getElementById: (id) => (id === 'cc-banner' ? root : null),
      querySelectorAll: (selector) => (selector.includes('.cats input') ? [box] : []),
      addEventListener: () => {},
      dispatchEvent: (event) => events.push(event.detail.granted),
    },
    localStorage: { length: 0 },
    location: { hostname: 'example.com', protocol: 'https:', reload: () => { reloads += 1; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    fetch: (url, init) => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      calls.push({ url, init, respond: resolve, fail: () => reject(new Error('offline')) });
    }),
    setTimeout: (fn, ms) => { if (ms === 15000) context.expire = fn; return 0; },
    clearTimeout: () => {},
  };
  context.window = {
    __consentState: { granted, consent, categories: ['essential', 'analytics'], cookies: {}, copy: {}, locale: 'en', cookieDomain },
  };
  new Function(...Object.keys(context), RUNTIME)(...Object.values(context));
  return {
    root, box, calls, events, jar, cookieWrites,
    window: context.window,
    state: context.window.__consentState,
    reloads: () => reloads,
    expire: () => context.expire(),
    tap: (act) => onClick({ currentTarget: root, target: { getAttribute: () => act } }),
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

const YES = { granted: ['essential', 'analytics'], consent: { id: 'abc', at: 1 } };
const jarWithYes = () => new Map([cookieFor(['analytics']).split('=')]);
const cookieHeader = (jar) => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');

/** The real service answers the runtime's request, and its Set-Cookie lands in the jar. */
async function record(p, call, engine = makeConsent()) {
  const response = await engine.handleConsentApi(
    new Request('https://example.com' + call.url, { method: 'POST', body: call.init.body, headers: { cookie: cookieHeader(p.jar) } }),
  );
  for (const line of response.headers.getSetCookie()) {
    const [name, value] = line.split(';')[0].split('=');
    if (/Max-Age=0/.test(line)) p.jar.delete(name); else p.jar.set(name, value);
  }
  call.respond(response);
  await settle(); await settle(); await settle();
}
/** How many trackers the next page would be served inert, of the fixture's three. */
const blockedNext = async (jar) => blockedScripts((await render(makeConsent(), cookieHeader(jar))).text).length;

test('the banner leaves on the tap, before the server answers, and impatient taps record one decision', async (t) => {
  t.mock.method(console, 'error', () => {});
  const p = page();
  p.tap('accept'); p.tap('accept'); p.tap('reject');
  assert.equal(p.root.hidden, true);
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].init.keepalive, true);
  assert.deepEqual(p.events, [], 'nothing is unblocked before the server has the choice');
  p.window.cookieConsent.open();
  assert.equal(p.root.hidden, true, 'a banner whose buttons would ignore the click is not reopened');

  await record(p, p.calls[0]);
  assert.deepEqual(p.events, [['essential', 'analytics']]);
  assert.ok(p.state.consent.id);
  assert.equal(p.box.checked, true, 'reopened, the banner shows the choice in force');
  assert.equal(p.reloads(), 0);

  p.tap('reject');
  assert.equal(p.calls.length, 2, 'a later change of mind is a new decision');
});

test('a withdrawal holds on the next page before the server has answered', async (t) => {
  t.mock.method(console, 'error', () => {});
  const p = page({ ...YES, jar: jarWithYes() });
  assert.equal(await blockedNext(p.jar), 0);
  p.tap('reject');
  assert.equal(await blockedNext(p.jar), 3, 'a link followed meanwhile loads no tracker');
  assert.equal(p.reloads(), 0);

  await record(p, p.calls[0]);
  assert.equal(p.reloads(), 1);
  assert.equal(p.jar.has('__consent_withdrawn'), false, 'the recorded answer replaces the marker');
  assert.equal(await blockedNext(p.jar), 3);
});

for (const [name, fail] of [
  ['the network drops', (p) => p.calls[0].fail()],
  ['the server answers 503', (p) => p.calls[0].respond(new Response('{}', { status: 503 }))],
  ['the server never answers', (p) => p.expire()],
]) {
  test(`when ${name}, a withdrawal holds and a yes activates nothing`, async () => {
    const no = page({ ...YES, jar: jarWithYes() });
    no.tap('reject'); fail(no); await settle(); await settle();
    assert.equal(no.reloads(), 1);
    assert.equal(await blockedNext(no.jar), 3);

    const yes = page();
    yes.tap('accept'); fail(yes); await settle(); await settle();
    assert.deepEqual(yes.events, []);
    assert.equal(yes.root.hidden, false, 'the question comes back');
    yes.tap('accept');
    assert.equal(yes.calls.length, 2, 'and can be answered again');
  });
}

test('a refusal holds even when another tab said yes after this page loaded', async () => {
  const p = page({ jar: jarWithYes() });
  p.tap('reject'); p.calls[0].fail(); await settle(); await settle();
  assert.equal(await blockedNext(p.jar), 3);
});

test('a first refusal that could not be recorded is still a refusal', async () => {
  const p = page();
  p.tap('reject'); p.calls[0].fail(); await settle(); await settle();
  assert.deepEqual(p.events, [['essential']]);
  assert.equal(p.root.hidden, true);
});

test('the withdrawal marker covers every host that shares the choice, and the answer expires it there', async (t) => {
  t.mock.method(console, 'error', () => {});
  const engine = makeConsent({ cookieDomain: '.example.com' });
  const { text } = await render(engine, cookieFor(['analytics']));
  assert.match(text, /"cookieDomain":"\.example\.com"/);
  const p = page({ ...YES, cookieDomain: '.example.com' });
  p.tap('reject');
  assert.match(p.cookieWrites.at(-1), /^__consent_withdrawn=1;.*Domain=\.example\.com; Secure$/);
  const response = await engine.handleConsentApi(new Request('https://example.com/api/consent', { method: 'POST', body: '{"granted":[]}' }));
  assert.ok(response.headers.getSetCookie().some((line) => /^__consent_withdrawn=;.*Max-Age=0.*Domain=\.example\.com/.test(line)));
});

test('every element the preferences panel looks up is one the banner renders', () => {
  // The title became a div while the runtime still looked for an h2: the line
  // saying which choice is recorded silently never appeared.
  const markup = bannerHtml(COPY_EN, DEFAULT_THEME, null);
  const lookups = [...RUNTIME.matchAll(/mount\.querySelector\('([^']+)'\)/g)].map((match) => match[1]);
  assert.ok(lookups.includes('.title'));
  for (const selector of lookups) {
    const needle = selector.startsWith('.') ? `class="${selector.slice(1)}"`
      : selector.startsWith('[') ? selector.slice(1, -1)
      : `<${selector}`;
    assert.ok(markup.includes(needle), `${selector} is not in the banner markup`);
  }
});
