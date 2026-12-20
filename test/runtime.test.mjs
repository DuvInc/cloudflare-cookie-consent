import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIME, RUNTIME_SOURCE } from '../src/runtime.ts';
import { bannerHtml } from '../src/ui.ts';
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

/** Runs the real runtime against the few DOM calls it makes, with a server that answers on demand. */
function page({ granted = ['essential'], consent = null } = {}) {
  const calls = [];
  const events = [];
  let reloads = 0;
  let onClick;
  const root = {
    hidden: false,
    addEventListener: (type, fn) => { if (type === 'click') onClick = fn; },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const context = {
    document: {
      cookie: '',
      getElementById: (id) => (id === 'cc-banner' ? root : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
      dispatchEvent: (event) => events.push(event.detail.granted),
    },
    localStorage: { length: 0 },
    location: { hostname: 'example.com', reload: () => { reloads += 1; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    fetch: (url, init) => new Promise((resolve, reject) => {
      calls.push({ url, init, answer: (body) => resolve({ json: async () => body }), fail: () => reject(new Error('offline')) });
    }),
  };
  context.window = {
    __consentState: { granted, consent, categories: ['essential', 'analytics'], cookies: {}, copy: {}, locale: 'en' },
  };
  new Function(...Object.keys(context), RUNTIME)(...Object.values(context));
  return {
    root, calls, events,
    state: context.window.__consentState,
    reloads: () => reloads,
    tap: (act) => onClick({ currentTarget: root, target: { getAttribute: () => act } }),
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the banner leaves on the tap, before the server answers, and impatient taps record one decision', async () => {
  const p = page();
  p.tap('accept'); p.tap('accept'); p.tap('reject');
  assert.equal(p.root.hidden, true);
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].init.keepalive, true);
  assert.deepEqual(p.events, [], 'nothing is unblocked before the server has the choice');

  p.calls[0].answer({ id: 'abc', at: 1, granted: ['essential', 'analytics'] });
  await settle();
  assert.deepEqual(p.events, [['essential', 'analytics']]);
  assert.equal(p.state.consent.id, 'abc');
  assert.equal(p.reloads(), 0);

  p.tap('reject');
  assert.equal(p.calls.length, 2, 'a later change of mind is a new decision');
});

test('a withdrawal reloads only once the server has written the cookie', async () => {
  const p = page({ granted: ['essential', 'analytics'], consent: { id: 'abc', at: 1 } });
  p.tap('reject');
  await settle();
  assert.equal(p.reloads(), 0);
  p.calls[0].answer({ id: 'def', at: 2, granted: ['essential'] });
  await settle();
  assert.equal(p.reloads(), 1);
});

test('a failed request still applies the choice and frees the buttons', async () => {
  const p = page();
  p.tap('reject');
  p.calls[0].fail();
  await settle();
  assert.deepEqual(p.events, [['essential']]);
  p.tap('accept');
  assert.equal(p.calls.length, 2);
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
