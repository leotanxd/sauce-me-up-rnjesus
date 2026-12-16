# Frontend — Sauce Me Up, RNJesus

Dark, TikTok-like vertical feed for the backend in `src/server/`, scaffolded
from the **Film Camera App Scroll Landing Page** template (Shutter Roll)
by Kedhareswer Naidu — MIT, via 21st.dev:
https://21st.dev/@kedhareswer/templates/film-camera-app-scroll-landing-page

What was kept from the template: the Vite + React + Tailwind v4 stack and
its core mechanic — scrolling dives into *one* print until it fills the
screen, framed like a phone. What was changed: the landing page, tabletop,
film stocks and night sections are gone; that one-item mechanic is repeated
as an infinite feed.

## The 3 requirements

1. **Dark, first item only** — true-black theme (`bg-black`, dark tokens in
   `src/client/index.css`). The feed API only ever returns the *first* page/cover
   image of one gallery (`firstImageUrl`); the frontend renders only that
   in the feed. The rest of a gallery is available separately: when the
   user pages through a sauce with ← / →, the card fetches the full page
   list on demand from `GET /api/sauce/{id}/pages` and caches it.
2. **TikTok-like scroll** — `.sauce-feed` uses `scroll-snap-type: y mandatory`,
   every `.sauce-card` is `100dvh` with `scroll-snap-align: start`. Scroll /
   swipe / ↑ ↓ keys move one item at a time; reaching the end pre-loads more.
3. **Toggleable blur** — images start blurred (`blur(28px)`, scaled slightly
   so edges don't leak). Toggle per tap on the image, with the Reveal/Blur
   button on the right rail, or the global Blur ON/OFF switch.

While batches generate, a small loading animation (a cute anime girl
sitting and waiting, `src/client/components/LoadingGirl.tsx`) shows on first load
and as a centered overlay during top-ups.

## Run it

See the root `README.md` / `docs/DEPLOY.md` for the full instructions. Short
version: run `npm run dev` from the repo root — http://localhost:5173, with `/api`
proxied to :8000.

In **development builds only**, if the backend is unreachable the feed
falls back to neutral demo placeholders (`src/client/lib/api.ts`) so the
scrolling/blur UX can be tested on its own. Production builds surface a
real error with a retry button instead.

## Layout

- `src/client/components/SauceFeed.tsx` — layout only: snap container and
  overlays, over the `useSauceFeed` state machine
- `src/client/components/SauceCard.tsx` — one full-screen item + blur toggle +
  ← / → paging buttons, over the `useGalleryPages` hook
- `src/client/hooks/useSauceFeed.ts` — feed state: batch loading, dedupe,
  Random | Popular switching (generation-guarded), infinite scroll, keys
- `src/client/hooks/useGalleryPages.ts` — per-card paging: lazy page fetch,
  pending-delta arrow handling, next-page preload
- `src/client/hooks/useIntersectionObserver.ts` — the shared observer lifecycle
- `src/client/components/LoadingGirl.tsx` — loading animation (static mp4 in
  `public/`; a poster frame shows instantly)
- `src/client/lib/api.ts` — `GET /api/sauce/next`, `/api/sauce/batch?n=`, and
  `/api/sauce/{id}/pages`; `BATCH_SIZE` lives here
- `src/server/` — Node/TypeScript app (`app.ts` is the composition root); feed
  endpoints send the first page only, `/pages` sends the rest on demand
