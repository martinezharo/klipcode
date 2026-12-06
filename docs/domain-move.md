# Moving from klipcode.com to klipcode.4oli.com

KlipCode moved to `klipcode.4oli.com` on 2026-12-05. Browser storage belongs to
an origin, so everything a visitor saved on `klipcode.com` (guest snippets,
unsynced edits, preferences) stays there unless something carries it across.

## How a browser's data moves

1. The first time a browser opens `/app` or `/es/app` on the canonical host,
   the middleware sets the `klipcode-move` cookie to a fresh nonce and sends it
   (307) to `https://klipcode.com/move?to=<the app URL>?moved=<nonce>`.
2. `/move` on the legacy host reads its IndexedDB workspace and a few
   preference keys, gzips them into the URL fragment, and returns to `to`. It
   only returns to the canonical origin. A library too large for a URL gets a
   JSON backup download instead.
3. The canonical app checks that `moved` matches the cookie, merges the data
   (newer edit wins, untouched welcome content is replaced, preferences only
   fill gaps), clears the URL and sets the cookie to `done`.

The code is in `src/lib/domainMove.ts` (URLs, shared with the middleware) and
`src/lib/domainMoveClient.ts` (codec and IndexedDB, browser only). Sessions
can't travel: signed-in users sign in again, and their unsynced edits upload
then.

## Cloudflare

The `Domain migration redirects` ruleset in the `klipcode.com` zone 301s every
GET to `klipcode.4oli.com`, except the paths the move needs:

```
http.host in {"klipcode.com" "www.klipcode.com"}
and http.request.method in {"GET" "HEAD"}
and not http.request.uri.path in {"/move" "/es/move"}
and not starts_with(http.request.uri.path, "/_next/")
```

## Switching it off (from mid-January 2027)

Once returning visitors have had time to come through:

1. Remove the two `not …` clauses from the Cloudflare rule, so all of
   `klipcode.com` redirects again.
2. Delete `src/lib/domainMove*.ts`, `src/components/MovePageClient.tsx`,
   `src/app/[locale]/move/`, the middleware branch, the `consumeMovedWorkspace`
   call in `KlipCodeApp`, the `domainMove` strings, the `/move` robots entries,
   and this document.
