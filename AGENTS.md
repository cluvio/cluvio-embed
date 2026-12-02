# AGENTS.md

Guidance for coding agents working on `@cluvio/embed`.

## What this is

The browser half of embedding a Cluvio dashboard: it creates the iframe for a sharing link, keeps
the link's signed secret fresh (asking a function the page supplies, which asks the page's own
server), sizes the iframe to the dashboard, and turns Cluvio's `postMessage` API into typed calls
and events. [cluvio/embedding-examples](https://github.com/cluvio/embedding-examples) uses it in
four apps.

```
src/protocol.ts    the messages a sharing link and its page exchange, as types
src/index.ts       CluvioEmbed, and the helpers it exports
test/              vitest, on happy-dom
```

## Rules

- **No runtime dependencies.** It ships as one ES module plus types, usable from npm or straight
  from a CDN with no build step. `devDependencies` only.
- **It never signs.** Signing needs the organization's embed secret, which belongs on the page's
  server. The library only receives tokens from the page's own function and hands them to the
  dashboard. Never add an option that takes the embed secret.
- **The protocol follows Cluvio's documented actions and events**
  (https://docs.cluvio.com/embedding/actions-events). Add an action or event when Cluvio supports
  it, under the name Cluvio uses; do not invent messages the dashboard does not understand.
  Messages go to, and are accepted only from, the dashboard's origin.
- **The README is the reference.** A change to the API (options, methods, events, exports) changes
  the README in the same commit.

## Commands

```sh
npm ci
npm test            # vitest, happy-dom
npm run typecheck
npm run build       # dist/index.js + types
```

CI runs all four on every push and pull request.

## Releasing

Publishing a GitHub release tagged `v<version>` stages that version on npm (`release.yml`,
`npm stage publish` with npm Trusted Publishing: no token, provenance attached). It goes live
when a maintainer approves it on npmjs.com; until then nobody can install it. The tag must match
`version` in `package.json`, so bump it first, along with the version in the README's CDN example.
