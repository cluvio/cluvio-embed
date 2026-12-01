# @cluvio/embed

Embeds a Cluvio dashboard, and keeps its signed secret fresh when the sharing link requires one.

Embedding has two halves. Your **server** signs a short-lived token with your organization's embed
secret, choosing what the viewer may see. This library is the **browser** half: it creates the
iframe, renews the token before it expires, sizes the iframe to the dashboard, and wraps the
`postMessage` API in typed calls and events. It never sees the embed secret.

A sharing link that doesn't require a secret has no server half: leave out `fetchToken`, and the
library does everything else.

No dependencies. TypeScript types included. One ES module, so it also works without a bundler.

```sh
npm install @cluvio/embed
```

Without a bundler, load it in a `<script type="module">`, from your own copy of `dist/index.js` or
from a CDN with the exact version in the URL:

```html
<script type="module">
  import { CluvioEmbed } from 'https://cdn.jsdelivr.net/npm/@cluvio/embed@1.0.0/dist/index.js';
</script>
```

## Usage

```ts
import { CluvioEmbed } from '@cluvio/embed';

const embed = await CluvioEmbed.mount({
  container: document.querySelector('#dashboard')!,
  dashboardsUrl: 'https://dashboards.cluvio.com', // every region; or your white-labelled domain
  dashboardId: 'e805-pqzp-g7rq',
  sharingToken: 'c208eb1e-4649-45a3-b8ff-4a094bda4249',
  fetchToken: async (signal) => {
    const response = await fetch('/api/embed-token', { method: 'POST', signal });
    if (!response.ok) throw new Error(`Token request failed: ${response.status}`);
    return (await response.json()).token;
  },
  locale: 'de-DE',
  currency: 'EUR',
  parameters: { timerange: 'previous_12_weeks', aggregation: 'week' },
});

embed.on('parametersChanged', ({ parameters }) => console.log(parameters.timerange));
embed.changeParameters({ timerange: 'previous_4_weeks' });
```

`fetchToken` asks **your** server, which signs from **its own** session. The
[embedding examples](https://github.com/cluvio/embedding-examples) show the server half in
Next.js, SvelteKit, Django and Rails, each beside this library.

Without a secret:

```ts
const embed = await CluvioEmbed.mount({
  container: document.querySelector('#dashboard')!,
  dashboardId: 'e805-pqzp-g7rq',
  sharingToken: 'c208eb1e-4649-45a3-b8ff-4a094bda4249',
});
```

## Options

| Option | |
|---|---|
| `container` | The element the iframe is appended to. |
| `dashboardsUrl` | Where sharing links are served. Default `https://dashboards.cluvio.com`. |
| `dashboardId`, `sharingToken` | The dashboard and its sharing link. Not secret. |
| `fetchToken(signal)` | Returns a freshly signed token. Called for the first token, before each one expires, and when the dashboard reports an expired one. Leave it out for a link without a secret. |
| `renewAt` | When to renew, as a fraction of the token's lifetime, between 0 and 1. Default `0.8`. |
| `locale` | BCP 47 tag: Cluvio's UI language and number and date formats. |
| `currency` | ISO 4217 code. Its symbol, and which side of the number it goes, follow `locale`. |
| `darkMode` | `true`, `false` or `'auto'` (the viewer's system setting). |
| `parameters` | `{ timerange, aggregation, filters }` the dashboard opens with. |
| `expandFilters` | Open Cluvio's filter bar. |
| `drillEvents` | Send `drillDown` and `drillSelect` (below); without it, Cluvio sends neither. |
| `autoHeight` | Size the iframe from `embedSize`. Default `true`. |
| `title` | The iframe's accessible name. |
| `signal` | An `AbortSignal`: aborting it destroys the embed, or cancels a mount still waiting for its first token. |

## Renewal

The token's lifetime comes from its `exp` and `iat` claims (sign both). It is counted from when the
browser asked for the token, by the browser's clock: a clock that is minutes off still renews on
time, and so does a token that took a while to arrive. A token with no time left, or signed for another
sharing link, is refused and fetched again like a failed request. At `renewAt` of the lifetime
the library calls `fetchToken` and posts the new token to the dashboard (`updateSharingSecret`).

It also renews when the dashboard sends `secretExpired`, and as soon as the page becomes visible
again if a renewal fell due while timers were not running (a sleeping laptop). Simultaneous
reasons share one request. A failed request is retried after 2, 5, 15, then every 30 seconds, and
reported as an `error` event. Sign tokens with `keep_open_after_expiration: true` so the dashboard
stays on screen while that happens.

Without `fetchToken` nothing is renewed: `embed.token` is `undefined`, `renew()` rejects, and a
`secretExpired` is reported as an `error` event with no `retryIn`.

## Methods

`changeParameters(parameters)`, `showReport(reportId)`, `showDashboard()`, `setDarkMode(dark)`,
`downloadPdf(reportId?)`, `downloadImage(reportId?)`, `downloadExcel()`, `refresh()`,
`renew()` (now, rather than when due), `navigate(target)`, `destroy()`.

`navigate({ dashboardId, sharingToken, fetchToken, parameters })` opens another sharing link in the iframe, for
example to answer `drillDown`. A token is signed for one sharing link, so it takes that link's own
`fetchToken`: it fetches the first token with it, refuses one signed for another link, and renews
with it from then on. Leave out `fetchToken` for a target link without a secret: the embed then
stops renewing, and `navigate` resolves to `undefined`.

A later `navigate` wins: one whose token arrives after a later call's rejects with an `AbortError`.
Called before the dashboard has loaded, `navigate` loads the target in its place.

`parameters` (`{ timerange, aggregation, filters }`, as in `changeParameters`) opens the target with
those filter values, such as the values of the drill-down. A secret's `fixed_parameters` still
restrict them. Dashboards ignore `parameters` until Cluvio releases its support for them.

```ts
embed.on('drillDown', async ({ dashboardId, filters }) => {
  const target = await linkFor(dashboardId); // your own lookup: the target's sharing token
  await embed.navigate({
    dashboardId,
    sharingToken: target.sharingToken,
    // Your server signs for that link, and checks the drill-down's values before it signs them
    fetchToken: (signal) => fetchDrillToken(dashboardId, filters, signal),
    parameters: { filters: Object.fromEntries(filters.map((f) => [f.variableName, f.value])) },
  });
});
```

`embed.token` is the current `TokenState`: the token, its decoded claims, `renewals`, and the
`receivedAt`, `expiresAt` and `renewsAt` dates. It is `undefined` on a link without a secret.

## Events

`embed.on(event, listener)` returns a function that removes the listener.

| Event | Params |
|---|---|
| `embedSize` | `{ width, height }` — the dashboard's size after it first renders; the iframe follows it. Not yet sent again when the height changes later (a frontend change for that is not yet released). |
| `parametersChanged` | `{ parameters: { timerange, aggregation, tz, filters: [{ variableName, selectedValues }] } }` |
| `parametersReverted` | — |
| `dashboardChanged` | `{ dashboardId, parameters }` |
| `drillDown`, `drillSelect` | `{ dashboardId?, filters }`, only with the `drillEvents` option. A drill-down to a dashboard the link grants moves the embed there instead (`dashboardChanged`). |
| `secretExpired` | — (the library answers it) |
| `token` | `TokenState` — a new token is in use. |
| `received` | `{ event, params }` — every message from the dashboard. |
| `sent` | `{ action, params }` — every action sent to it. |
| `error` | `{ error, reason, retryIn }` — fetching a token failed, and is retried after `retryIn` ms. Without `retryIn`: the dashboard sent `secretExpired` on an embed without `fetchToken`. |

Messages are accepted only from the iframe's own window and the dashboards origin, and actions are
posted to that origin only. Actions sent before the dashboard has loaded are queued.

Also exported: `decodeToken(token)` (reads claims, does not verify), `readParameters(parameters)`
(filters as a map) and `currencyFormat(locale, currency)`.

## Development

```sh
npm test            # vitest, happy-dom
npm run typecheck
npm run build       # dist/index.js + types
```
