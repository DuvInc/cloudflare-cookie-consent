# cloudflare-cookie-consent

**Your cookie banner asks, but your trackers have already run. This one decides
before the first byte: the HTML arrives with every tag you have not been allowed
to load already inert.**

![cloudflare-cookie-consent: a dithered banner with the project name and its one-line summary](docs/hero.png)

A consent management platform is a script. It loads after the page starts
parsing, so it either races your trackers (and loses, for the ones in the
`<head>`) or holds them back with a client-side patch that every tag manager and
every new snippet has to cooperate with.

This is a Cloudflare Worker that does it on the way out instead. The consent
cookie is first-party, so it is on the request. The Worker reads it, and rewrites
the HTML stream before anything reaches the browser: a tag without consent leaves
as `type="text/plain"`, which the browser does not run and the preload scanner
does not fetch. No CMP script. No flash of tracking. No runtime dependency.

```ts
import { createConsent } from 'cloudflare-cookie-consent';

const consent = createConsent({
  site: 'my-site',
  vendors: [{ match: 'analytics.example.com', category: 'analytics' }],
  cookies: { analytics: ['_my_analytics_id'] },
});

// in your Worker's fetch():
//   POST /api/consent, GET /api/consent/banner      -> consent.handleConsentApi(request, env)
//   a page:  const asset = await env.ASSETS.fetch(consent.pageRequest(request));
//            return consent.applyConsent(request, asset);   // tags without consent are already inert
```

```html
<script data-consent="analytics">/* your analytics snippet */</script>
<noscript data-consent="marketing"><img src="https://pixel.example.com/p.gif"></noscript>
```

The engine is 1,289 lines of TypeScript with comments, no npm dependency, and the
script it adds to a page is **2.4 KB gzipped** (7 KB raw). A visitor who has not
chosen yet gets the banner on top: **3.8 KB gzipped for both**, in the document,
so it paints with the first frame and moves nothing.

![The example site served by the Worker with no choice yet: the analytics script blocked, its cookie absent, the marketing pixel emptied, and the banner with Decline and Accept the same size, Accept on the right](docs/banner.png)

## How it works

```text
  browser                          Worker                              asset layer
     |   GET /pricing                 |                                      |
     |   Cookie: __consent=1~...      |                                      |
     |------------------------------->|   pageRequest(): drop If-None-Match, |
     |                                |   If-Modified-Since                  |
     |                                |------------------------------------->|
     |                                |<-------------------------------------|  the static HTML
     |                                |                                      |
     |                                |   applyConsent(): HTMLRewriter, streaming
     |                                |     <script data-consent="analytics">  -> type="text/plain"
     |                                |     <img src="px.vendor.com/...">      -> src parked in data-consent-src
     |                                |     <noscript data-consent="...">      -> emptied
     |                                |     + banner and a 2 KB runtime before </body>
     |<-------------------------------|   no ETag, private no-cache, Vary: Cookie
     |
     |  click "Accept"  POST /api/consent {granted:[...]}
     |------------------------------->|  one row in D1 (optional), Set-Cookie: __consent (HttpOnly)
     |<-------------------------------|
     |  the runtime swaps each inert script for a live copy. No reload.
     |  A withdrawal sweeps the cookies and reloads: the next document is inert again.
```

**The decision is made on the server, so the cookie can be HttpOnly.** No
third-party script can read the choice and none can forge one. A client-side CMP
cannot offer that, because its own script has to read the cookie.

**Neutralise, never delete.** A tagged script keeps its `src`, its attributes and
its body, with an unknown `type`. That is enough for the browser to skip it and
for the preload scanner to leave the URL alone, and it keeps everything the
runtime needs to bring it back in place on a "yes". Deleting the node would make
consent mean "reload the page".

**Three ways a tag can be recognised, in order of honesty:**

| Mechanism | What it covers | Catch |
| :--- | :--- | :--- |
| `data-consent="analytics"` on the tag | scripts, inline snippets, `<img>`, `<iframe>`, `<noscript>` | you must edit the HTML |
| `vendors: [{ match, category }]` | any element with a `src` or `href` containing the match | inline snippets are invisible to it: the Worker does not run JavaScript |
| `scripts/check-consent.mjs` at build | a known third party **without** the attribute | only signatures you listed |

The attribute is the honest route: explicit and auditable. The vendor list is a
belt for a tag that arrives with a URL and was never marked. The build guard
exists because an unknown tool pasted as-is passes the build, passes the deploy,
and the banner keeps showing as if all were well.

**Untagged and from no known vendor means strictly necessary.** Defaulting the
other way breaks a site on its first deploy, and a consent tool that breaks the
site gets removed the same day.

**The cookie is a readable string**, on purpose, so you can read it in devtools:

```text
__consent=1~analytics,marketing~k3f9x2~1760000000
          ^  ^                  ^      ^
          |  |                  |      decision time (unix seconds)
          |  |                  reference shown to the visitor, also in the log
          |  categories granted besides essential
          policy version: bump it when a vendor is added, and everyone is asked again
```

**The proof log is optional for the engine, and one row per decision.** With a D1
binding named `DB`, each decision writes one row: a 16-character reference, site,
time, policy version, a hash of what the banner said, categories, country, locale,
and a salted, truncated hash of the User-Agent. No IP. A visitor who comes back ten
times writes nothing. (Optional for the engine, not for a site you run in
production: `scripts/check-consent-wiring.mjs` fails a build whose Worker has no
binding, because a missing log looks exactly like a quiet day.) Without the binding, decisions are still
honoured and the Worker logs `consent-proof-no-binding`. If the insert fails, the
visitor's choice is **still honoured**: a person must be able to refuse when your
database is down, and an error page would leave them with a banner and no way to
say no. The hole is shouted in the logs (`consent-proof-write-failed`), not
inflicted on the visitor.

**What was shown is stored too, once per version.** A row that says "policy version
2" does not say what the banner read. The first decision of each isolate runs one
`INSERT OR IGNORE` into `consent_policy`: the resolved text of every language, the
categories offered, the held-back vendors and cookies and the reject layout, under a
hash of that content. `consent_log.policy_hash` points at it. Existing version, no
row written; a changed sentence under the same `policyVersion` is a new hash.
EDPB Guidelines 05/2020 (par. 108) ask for "a copy of the information that was
presented to the data subject", and add that pointing at a correct configuration is
not enough.

**The body and the writes are capped.** The request body is limited to 4 KB (a
decision is a few dozen bytes; over it, a 413). Each address may write 30 proof
rows a minute, counted by IPv6 /64 so that rotating through a subscriber's
addresses buys nothing. Past the limit the visitor still gets the cookie and a
200: only the proof row is skipped, and the Worker logs
`consent-proof-rate-limited`. A counter must never be the reason somebody cannot
refuse. See step 6 for the optional rate-limit binding.

## Try it locally

```bash
git clone https://github.com/DuvInc/cloudflare-cookie-consent
cd cloudflare-cookie-consent
npm test                  # 65 tests, no network, no key, no npm install
npm run example           # installs wrangler in example/, serves http://localhost:8787
```

The example is a two-page static site with a fake analytics script and a fake
marketing pixel. Open the network tab before you choose: nothing is requested.
Accept, and the script starts without a reload. Withdraw, and the page reloads
and the cookie is erased. The local D1 database gets one row per decision.

In another terminal, the live check, against the real HTMLRewriter:

```bash
npm run check:example     # 24 checks, including "a conditional request gets 200, not 304"
```

`npm test` uses a small stand-in for HTMLRewriter (`test/helpers/html-rewriter.mjs`)
because Node has none. It is right for well-formed documents and proves nothing
about Cloudflare's parser, which is why the example and the live check exist.
Nothing here needs a Cloudflare account: wrangler runs it all locally.

## Putting it on your site

The engine is a function of a config object, not a module that imports your
config. Install it as a dependency pinned to a tag, and import it. Do not copy
`src/` into a site: a copy is a fork that never receives the next fix (five copies of
this engine had drifted apart on the sites that ran it before they all imported it).

```jsonc
// package.json
"dependencies": { "cloudflare-cookie-consent": "github:DuvInc/cloudflare-cookie-consent#v0.2.2" }
```

npm writes `git+ssh` into the lockfile for this shorthand, and `npm ci` still installs
on a machine with no SSH key (checked with ssh disabled: it falls back to HTTPS), so
a CI such as Cloudflare Workers Builds needs nothing more. The lockfile pins the
commit behind the tag. The package ships TypeScript source and no build step: a
bundler (wrangler) reads it as it reads your own code, and a site's `tsconfig` needs
`allowImportingTsExtensions`. A site changes version on purpose, by editing the tag
and the lockfile in one pull request; the wiring check refuses a branch name.
`cloudflare-cookie-consent/testing/html-rewriter` exports `FakeHTMLRewriter`, the Node stand-in the engine's own tests use, for a site's tests that run its Worker outside workerd.
Then, in order:

### 1. Mark every third party

Put `data-consent="analytics"` or `data-consent="marketing"` on **the tag that
carries the code**. If unsure, `marketing`. `essential` is never for a third
party.

```html
<script data-consent="marketing">/* a chat widget, a pixel loader */</script>
<noscript data-consent="marketing"><img src="https://pixel.example.com/p.gif" alt=""></noscript>
```

- **A pixel's `data-consent` goes on the `<noscript>`, not the `<img>`.** The
  content of a `<noscript>` is opaque to HTMLRewriter, which can only empty it.
- **An `<img>` or `<iframe>` outside a `<noscript>`** may carry the attribute
  itself: its `src` is parked in `data-consent-src` and put back on consent.
- **A `type="module"` script** keeps its type: it is stored in
  `data-consent-type` and restored.

### 2. Add its signature to the build guard, before pasting its snippet

Copy `scripts/check-consent.mjs` into your repo and run it after your build:

```bash
astro build && node scripts/check-consent.mjs dist     # any static output folder
```

It fails if a known third party sits in an unmarked tag, and fails if it found no
HTML at all (a wrong folder must not turn it green). Your own tools go in a JSON
file: `--markers markers.json`, each entry `{ "pattern": "regex", "name": "...",
"category": "analytics" }`.

### 3. Declare the site

```ts
const consent = createConsent({
  site: 'my-site',                     // key in the proof log (required)
  policyVersion: 1,                    // bump when a vendor or a purpose changes
  vendors: [{ match: 'analytics.example.com', category: 'analytics' }],
  cookies: {
    analytics: ['_my_analytics_id'],   // erased when the category is not granted
    marketing: ['_px'],
    retired: ['_ga', '_gid'],          // never offered, never granted: swept on every page
  },
  copy: { en: { body: 'We use analytics. Decline and nothing loads.' }, fr: COPY_FR },
  theme: { accent: 'var(--color-brand)', radius: 'var(--radius)' },
  cookieDomain: '.example.com',        // optional: one choice across subdomains
  rejectStyle: 'button',               // or 'link'
  googleConsentMode: false,            // true: Consent Mode v2 defaults, rendered from the cookie
});
```

| Option | Default | What it does |
| :--- | :--- | :--- |
| `site` | required | Key in `consent_log.site`. One database can serve many sites. |
| `policyVersion` | `1` | A stored choice with another version counts as "no choice": the banner asks again. |
| `vendors` | `[]` | URL substrings recognised on `script`, `iframe`, `img` and on `preconnect`, `dns-prefetch` and `preload` links. |
| `cookies` | `{}` | Per category: exact first-party cookie names to erase, and `localStorage` keys **by prefix**. |
| `copy` | English | Per language (the first two letters of `<html lang>`), merged over the built-in English. HTML is allowed in values. A category you leave out of `categories` is not offered, and "Accept all" does not grant it. |
| `theme` | light + dark | Any CSS value, including `var(--token)`. Leave the `dark*` keys out for no dark mode of its own (right when your tokens already switch). |
| `cookieDomain` | host-only | `.example.com` shares one choice across subdomains, only on a request that really is on that domain. |
| `rejectStyle` | `'button'` | `'button'`: Decline and Accept the same size, Accept on the right. `'link'`: Accept is large and Decline is a text link. |
| `googleConsentMode` | `false` | Emits Consent Mode v2 defaults at the top of `<head>`: `denied` for an undecided visitor, `granted` outright for a returning one. |
| `preferencesPath` | `/cookie-information#cookie-preferences` | Where `clearConsent` redirects. |

Language comes from `<html lang>`, read by the rewriter, so one config serves
every locale of a multilingual site.

### 4. Wire the Worker

```ts
import { createConsent, type ConsentEnv } from './consent/index.ts';

type Env = ConsentEnv & { ASSETS: { fetch(request: Request): Promise<Response> } };
const isPage = (pathname: string) => !/\.[a-z0-9]+$/i.test(pathname);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname.startsWith('/api/consent')) {
      const handled = await consent.handleConsentApi(request, env);
      if (handled) return handled;
    }
    if (!isPage(pathname)) return env.ASSETS.fetch(request);

    const asset = await env.ASSETS.fetch(consent.pageRequest(request));
    return asset.ok || asset.status === 404 ? consent.applyConsent(request, asset) : asset;
  },
};
```

What each of the four functions is for:

| | |
| :--- | :--- |
| `handleConsentApi(request, env)` | `POST /api/consent` records a decision and sets the cookie. `GET /api/consent/banner?locale=` returns the banner markup (footer link, preferences page). `null` for any other URL, so the router carries on. |
| `pageRequest(request)` | The request to send to the asset layer for a page: conditional validators removed, so it cannot answer 304. |
| `applyConsent(request, response)` | The transform. Non-HTML responses pass through. HTML is rewritten, and its headers become: no `ETag`, no `Last-Modified`, `Cache-Control: private, no-cache`, `Vary: Cookie`. |
| `clearConsent(request)` | Erases the choice and redirects to the preferences page. For a "start over" link and for testing. |

Apply the transform to the 404 page as well: it has the same layout, so the same
trackers. The two routes `/api/consent` and `/api/consent/banner` are fixed (the
runtime calls them).

### 5. Run the Worker first on every document

```jsonc
"assets": {
  "directory": "./dist",
  "binding": "ASSETS",
  "not_found_handling": "404-page",
  // Everything, minus the assets. NEVER a list of pages.
  "run_worker_first": ["/*", "!/assets/*", "!/_astro/*", "!/*.css", "!/*.js", "!/*.woff2"]
}
```

A page missing from an enumerated list never reaches the Worker and ships its
trackers with no banner. The two mistakes do not cost the same: a forgotten
exclusion costs one Worker invocation on an asset, a forgotten page costs a
tracker without consent. One site did exactly this and lost three pages to it.

### 6. Add the proof log

```bash
npx wrangler d1 create consent
# paste the id into wrangler.jsonc as a d1_databases binding named DB
npx wrangler d1 migrations apply consent --remote      # migrations/0001, 0002
npx wrangler secret put PROOF_SALT                     # salts the User-Agent fingerprint
```

Apply a new migration **before** any Worker runs the engine version that needs it:
0002 is additive, so an older engine keeps working against it, and the newer one
fails its INSERT (the visitor is not affected, the proof row is lost) against a
database without it. A site on `cloudflare-cookie-consent` can run
`node node_modules/cloudflare-cookie-consent/scripts/check-consent-wiring.mjs --wrangler wrangler.jsonc`
in its checks (`--wrangler cloudflare.config.ts` for a site on the `cf` CLI, Node 22.18 or later): it fails when no `DB` or `CONSENT_DB` binding names the shared
database, when a local copy of the engine appears in the repo, and when the
dependency is not pinned to a tag or a commit.

**Retention.** The engine exports `purgeConsentLog(db)` and `RETENTION_DAYS` (365):
one scheduled Worker, for the one database, deletes by date and by nothing else (an
index on `at` serves it). It refuses a retention shorter than 190 days, the validity
of a choice. Why 12 months, and why an earlier row is not deleted when a visitor
changes their mind: see the skill. Not legal advice.

The schema is a migration, not a `CREATE TABLE IF NOT EXISTS` in the handler:
that form does nothing when the table exists with other columns, so a schema
change goes unnoticed until the first INSERT fails. One database can serve every
site you run: `site` is a column.

**Cap the proof rows per address (optional).** Without anything, an in-isolate
counter (30 writes a minute per address, per isolate) already bounds them. For a
limit shared across isolates, add a Workers Rate Limiting binding named
`CONSENT_LIMITER` and the engine uses it instead:

```jsonc
"ratelimits": [
  { "name": "CONSENT_LIMITER", "namespace_id": "1001", "simple": { "limit": 30, "period": 60 } }
]
```

`namespace_id` is **account-wide**: two Workers on one Cloudflare account that
use the same id share one counter. Pick your own, one that no other Worker of
the account uses. The binding is optional: a fork without it keeps working.

### 7. Give visitors a way to change their mind

A page of your own, with the panel mounted where you want it:

```html
<div id="cc-preferences"></div>
```

It renders the same markup as the banner, with a status line ("Choice recorded on
... reference ...") that updates when they act. Then link your footer to it
(`/cookie-information#cookie-preferences` by default). Withdrawing has to be as
easy as giving consent, and a page you can reach is easier than a bottom sheet
you have to find. In the same change, **describe what really loads**: name,
purpose, provider, a lifetime you checked, and a link to the provider's policy.

### 8. Verify what is served, not what is in the repo

```bash
node scripts/check-consent-live.mjs https://your-site.example \
  --paths /,/pricing,/cookie-information --expect-blocked 2
```

In each state (no choice, accepted, refused) it checks that tags are neutralised
or not, that the banner is there or not, that a conditional request gets a 200
and not a 304, that headers are right, and that the 404 page carries the runtime.
Pin `--expect-blocked` once you know the number: when you add a marked third
party the count goes up, and updating it is the proof that the new tag is
filtered. Then once, in a real browser: no request to the third party before the
choice, it starts after "Accept", it is gone after a withdrawal.

## What it costs

| | |
| :--- | :--- |
| Worker invocations | **One per page view**, because `run_worker_first` sends every document through the Worker. Assets stay on the static layer and are not invoked. |
| Added bytes, undecided visitor | 3.8 KB gzipped (banner, its CSS, the runtime) |
| Added bytes, visitor who chose | 2.4 KB gzipped (runtime only) |
| Added latency | None to first byte: the rewrite streams |
| D1 | **One row per decision**, never per page view. Written once, read never by the engine. |
| npm dependencies | 0 in the package. wrangler is a dev dependency of `example/` only. |

Look at your plan's Worker request limits before turning this on for a site with
a lot of traffic: every page view is one.

## Already handled for you

This engine ran on four production sites before it was published here. Each
problem below happened on one of them, and the fix is now in the engine: you get
it without doing anything.

- **A withdrawal no longer brings the trackers back.** The page is re-requested
  without validators and answered `private, no-cache`, `Vary: Cookie`, with no
  `ETag`, so the browser can never reuse a `304` rendered for the old choice.
- **Withdrawing erases the identifier, not only the cookie.** Analytics SDKs also
  persist in `localStorage` (PostHog under keys suffixed `__flags`): the sweep
  clears cookies and `localStorage` keys by prefix, on every parent domain.
- **A withdrawal holds from the tap.** The consent cookie is `HttpOnly`, so only
  the server's answer can change it. Until then the browser sets
  `__consent_withdrawn`, and a Worker that sees it blocks everything: a link
  followed meanwhile, a dropped connection or a 503 never brings a tracker back.
- **A yes that could not be recorded activates nothing.** The banner comes back.
- **A malformed cookie is "no choice", not a 500.** `__consent=%%%%` used to throw
  in `decodeURIComponent` on every page.
- **A page without `</body>` still gets its banner.** The runtime is injected at
  the end of the document if the `</body>` handler never fired, so a page is never
  left with its trackers blocked and no way to consent.
- **The preferences panel shows the choice was taken**: its status line and
  checkboxes refresh after a decision.
- **Two `__consent` cookies on one request** (host-only and shared): the newest
  decision wins, and the old host-only one is expired.
- **A shared `cookieDomain` is only applied on that domain**, so a branch preview
  on `.workers.dev` or `localhost` still saves the choice.
- **The proof log can fail without blocking a refusal.** The cookie is set
  whatever D1 answers.

## Things to know when you put it on your site

What the engine cannot do for you, because it lives in your build, your
framework or your Cloudflare settings.

- **`run_worker_first` must be everything minus the assets** (step 5). A list of
  pages once left three pages shipping trackers with no banner.
- **A framework that compiles scripts can drop the marker.** In Astro, keep
  `is:inline` on a marked script, and never use `define:vars` with it: it silently
  discards every other attribute, `data-consent` included. Pass values as `data-*`
  and read them with `document.currentScript.dataset`. Test with the framework
  version in your **lockfile**: it passed locally on a newer Astro.
- **A tag manager hides your third parties from the repository.** One container
  loaded GA4, Clarity and Umami on top of the tool everyone knew about. Read what
  a container loads (`gtm.js?id=...`) before removing it, and put the third parties
  in your code, marked.
- **Cloudflare Web Analytics injects its beacon after the Worker**, so it leaves
  without consent and no guard sees it. Set the site to `lite` mode (no beacon for
  EU visitors) and check the HTML served from the EU, not only the build.
- **The build guard only knows the third parties in its list.** Add a vendor's
  signature before pasting its snippet, not after.
- **A live check that finds nothing to block is a failure.** A site redeployed
  without its analytics token has no tag to block and looks perfect. Likewise, an
  absence check looks for a vendor's host (`vendor.com`), not its name, which may
  appear legitimately (in the `retired` list, for instance).
- **On `localhost`, cookies ignore the port.** Another project's dev server can
  answer as "already decided": call `/api/consent-reset` (or clear cookies) first.
- **`wrangler dev` keeps a stale asset manifest** after you delete and rebuild the
  output folder. Restart it.

**The `retired` category.** When you remove a tool, its cookies stay on the
devices of returning visitors, sometimes for two years. The runtime sweeps, on
every page, the cookies of every category that is not granted. A category that is
never offered and so never granted (call it `retired`) is therefore swept on
every page, with no engine change: list the exact cookie names in
`cookies.retired` (`_ga_<ID>` carries your ID, read it from the old container)
and `localStorage` keys by prefix. Remove them from the config once they have
expired. Cookies a vendor set on **its own** domain are out of reach.

**Google Consent Mode.** With `googleConsentMode: true`, a returning
visitor gets `granted` on the first frame. A client-side CMP has to emit
`denied`, then an `update` once its own script has run, so every returning
visitor pays `wait_for_update` and risks losing hits.

## What this is not

- **Not legal advice.** It blocks what you mark and records what a visitor chose.
  Whether your purposes, your wording and your lifetimes comply with the rules
  that apply to you is your question to a lawyer. Regulators such as the CNIL and
  the EDPB expect refusing to be as easy as accepting: that is why `rejectStyle`
  defaults to two equal buttons, and `'link'` is there for people who choose it
  knowingly.
- **Not for cookies a third party sets on its own domain.** `.linkedin.com`
  cookies cannot be erased from your page. Only never letting them be set
  counts, which is what the block does.
- **Not able to neutralise a tracker bundled into your JavaScript.** The Worker
  does not run or read JavaScript. A script that loads another dynamically is
  blocked by its first tag, not by what follows, and a tracker inside an app
  bundle already ran when the Worker last saw it. An app needs a client bridge:
  read `window.__consentGranted` (set in `<head>` before anything runs), listen to
  the `cookie-consent` event the runtime dispatches on a choice, and start the
  tracker only on a yes. `window.cookieConsent.open()` reopens the choice.
- **Not for sites that are not on Cloudflare**, or whose HTML is built in the
  browser: the Worker rewrites HTML it can see. An empty shell with a script that
  renders everything has nothing to neutralise.
- **Not a vendor catalogue or an IAB TCF string.** Two categories, `analytics`
  and `marketing`, plus `essential`. That is the whole model.
- **Not a firewall.** `/api/consent` writes at most one row per request, 30 a
  minute per address (IPv6 by /64), and the body is capped at 4 KB. One
  deployment saw a bot write 280 rows from one fingerprint in a night; the limit
  bounds that, it does not stop a distributed flood. Past it the cookie is still
  set and only the row is skipped. For a limit shared across isolates, bind a
  Workers Rate Limiting binding as `CONSENT_LIMITER` (step 6).
- **Not a visitor count.** The fingerprint hashes only the User-Agent, so several
  visitors on the same browser share one. It proves that a decision was made, not
  how many people made one.
- **Not a cache-friendly design.** Every page is rendered per cookie. That is the
  price of deciding before the first byte.

## Credits

Built on Cloudflare's [HTMLRewriter](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/),
static assets and D1. Extracted from the engine that runs on several sites at
once, including multilingual ones and one with a shared cookie across
subdomains.

MIT licensed. See [CONTRIBUTING.md](./CONTRIBUTING.md) to send a patch, and
[AGENTS.md](./AGENTS.md) if an AI agent is doing the work.
