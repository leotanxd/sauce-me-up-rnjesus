# Sauce Me Up, RNJesus

A TikTok-style vertical feed of random English-language sauces — or
the currently popular ones, if you'd rather. Every visit serves up
different galleries, one full-screen card at a time — no account, no
setup, no tracking, and leaves no individual page traces on your browser history, so just scroll.

> As of 2026, November 30th, this project is currently being released as a public beta prototype, and if for some reason people actually start using this, then I will update the website. Otherwise, I only made this project just for the fun of it, and I might not update it, unless I feel like updating it. Also, if you do decide to use it for some reason, then I highly recommend using it on your computer, not your mobile device. The animations are really laggy on mobile devices.

## ▶ Try it live

**[https://sauce-me-up-rnjesus.onrender.com](https://sauce-me-up-rnjesus.onrender.com)**

Click the link and the feed loads right in your browser. (It's on a
free host, so the very first load after a quiet period can take up to
a minute while the service wakes up — the waiting animation means
it's working.)

## Features

- **Random | Popular modes** — draw from the whole catalogue, or from
  what's popular this week.
- **No repeats** — the last 1000 sauces served are remembered
  server-side, and your browser remembers the last 500 per mode
  across visits, so scrolling never loops back on itself — not
  even after a refresh.
- **One sauce ahead, always** — the next sauce is prefetched while you read
  the current one, so there's always another card — no waiting, no top-up
  pauses.
- **Blur on by default** — every image starts blurred; tap the image
  to show it.
- **Image-only zoom** — pinch, double-tap, `Ctrl`+scroll or the
  `+`/`−` keys zoom the picture alone; every button and caption
  stays its normal size. `Ctrl`+`Shift`+scroll does the reverse —
  it scales the UI only — and that level is remembered between
  visits.
- **In-gallery paging three ways** — the ‹ › buttons, the ← → arrow
  keys, or a horizontal swipe on the image.
- **Page X of Y, always shown** — every card displays its page
  indicator in the right-side column, from the moment it loads.
- **Condensed titles** — long titles shrink to a few words at any
  screen size; tap to expand the full title in a narrow panel, tap
  again to collapse.
- **Dim mode** — one toggle hides the right-side column and every
  other button and caption, leaving just the image (and the Dim
  toggle itself, so you can get back).
- **Thumb-sized controls** — the feed's main buttons (paging ‹ ›,
  ↗ Source, Random | Popular, Dim, and Retry) are at
  least 48px in both dimensions, sized for thumbs on mobile and
  easy clicking on desktop.
- **Feed windowing** — only the cards near the one you're viewing
  are mounted, so long sessions stay light and smooth.
- A loading animation while the next sauce loads.

## How to use it

| Action | What it does |
| --- | --- |
| Scroll / swipe up-down, or `↑` / `↓` arrow keys | Move to the next / previous sauce |
| Swipe left / right on the image | Next / previous page of the sauce you're viewing |
| `→` arrow key (or the `›` button) | Next page of the sauce you're viewing |
| `←` arrow key (or the `‹` button) | Previous page of that sauce |
| Tap the image | Toggle the blur |
| Pinch on the image, or `Ctrl`+scroll / trackpad pinch | Zoom the image only — buttons and text keep their size |
| Double-tap the image | Toggle 2.5× image zoom, centred where you tapped |
| Drag while zoomed | Pan around the zoomed image |
| `+` / `−` keys | Zoom the image in / out; `0` or `Esc` resets the image zoom |
| `Ctrl`+`Shift`+scroll | Zoom the buttons and text only (the UI), not the image |
| `Ctrl`+`Shift`+`0` | Reset the UI zoom |
| **Dim: ON/OFF** toggle (right side) | Hide / show all buttons and text |
| Tap the title | Expand a condensed title; tap again to collapse |
| **↗ Source** button | Open the gallery at the source site |

Things to know:

- Each card shows the sauce's ID (`#…`), its title, and a
  **Page X of Y** indicator together in the right-side column,
  above the Dim toggle.
- The first page is what loads with the feed; the rest of a
  gallery's pages are fetched lazily, only when you start paging
  through it — by button, arrow key, or first swipe.
- While dimmed, everything hides except the image and the Dim
  toggle itself (at reduced opacity). Tapping the image still
  toggles blur; it doesn't exit dim mode.
- While sauces are generating (first load, or when you reach the
  end of the feed), a waiting animation plays in the center of the
  page.
- Nothing persists across reloads — blur and dim reset, and
  refreshing starts a fresh feed with different sauces. The one
  exception is the UI zoom level (`Ctrl`+`Shift`+scroll), which is
  remembered between visits.

## Architecture

One TypeScript monolith: a Node 24 server, a React client, and shared
API contracts in a single root package. The server serves the API and
the built frontend as one service.

- **`src/server/`** — Node built-ins HTTP server (no framework),
  composed in `createApp()`, plus the CLI front end.
  - `upstream/` — JSON transport with retry/backoff, hard deadlines,
    403/429 cooldown, and the global waiting token bucket; per-mode
    search pools; defensive upstream models; CDN URL building; and
    the `NhentaiClient` facade.
  - `picker.ts` — reserve-at-draw picks: an ID is synchronously
    checked-and-reserved before any await, batches generate in
    parallel (concurrency cap 4), and duplicates are never served.
  - `stores.ts` — no-repeat window (last 1000 served) and detail
    cache (300s TTL, max 128 entries).
  - Cache-header policy: `/assets/*` immutable, other non-API 200
    responses `no-cache`, `/api/*` unstamped.
  - Truthful `/api/health`: always HTTP 200, upstream
    `ok`/`stale`/`unknown`, never probes upstream.
  - `/api/metrics` + `X-Request-ID`: low-cardinality in-process
    counters; request IDs prefix server log lines.
- **`src/client/`** — Vite + React + Tailwind. State lives in hooks
  (`useSauceFeed`, `useGalleryPages`, `useHorizontalSwipe`,
  `useImageZoom`, `useUiZoom`); components are layout only.
- **`src/shared/`** — API types, constants, and validation shared by
  client and server.
- **`api/`** — the former Python implementation, retained only as a
  parity oracle until independent QA passes. It is not used by the
  TypeScript server, Dockerfile, or E2E stub.

Project layout:

```
src/client/   React feed UI
src/server/   Node/TypeScript API + upstream client + CLI
src/shared/   Shared API contracts
tests/        Server/shared Vitest suites and fixtures
e2e/          Playwright suite + TypeScript stub upstream
api/          Python parity oracle (temporary)
docs/         Deployment walkthrough (DEPLOY.md)
Dockerfile    Single-service Node image
```

## Development

Prerequisite: Node 24.

```bash
npm ci
npm run dev          # TypeScript API on :8000 + Vite UI on :5173
npm run build        # dist/client + dist/server.mjs + dist/cli.mjs
npm start            # built server (honours $PORT / $HOST)
npm run cli          # command-line front end (after build)
```

## Tests & CI

```bash
npm test             # client + server/shared Vitest
npm run typecheck    # client + server TypeScript, no emit
npm run lint         # eslint (flat config)
npm run build        # production client + server bundles
npm run e2e          # Playwright against the TypeScript stub
```

CI runs the TypeScript gates and Playwright E2E on Node 24. While the
Python oracle remains, CI also runs its pytest/ruff/mypy gates so
parity regressions are visible before the oracle is removed.

## Deployment

One Docker image: a multi-stage Node 24 build compiles the client and
server, then runs `node dist/server.mjs` as a non-root user, honouring
`$PORT`, with a Node healthcheck against `/api/health`. It deploys to
Render's free plan. The no-repeat memory and caches live per-process,
so the service runs a single instance. See
[docs/DEPLOY.md](docs/DEPLOY.md).

## Credits

*This project was inspired by this YouTube video:
https://youtu.be/prKGwxYQ00E?si=fGYCTsLfWcJHLPg3*
