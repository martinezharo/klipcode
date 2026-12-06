"use client";

import { useEffect, useState } from "react";
import { getDictionary } from "@/i18n";
import {
  canonicalOrigin,
  encodeMovePayload,
  isEmptyPayload,
  MAX_MOVE_URL_LENGTH,
  MOVE_FRAGMENT_KEY,
  parseReturnUrl,
} from "@/lib/domainMove";
import { collectMovePayload } from "@/lib/domainMoveStore";
import { localeHref, type Locale } from "@/lib/locale";
import { Spinner } from "@/ui/Spinner";

interface Backup {
  href: string;
  continueTo: string;
}

/**
 * Runs on the legacy domain: reads this browser's workspace and returns to the
 * canonical app with it in the URL fragment. See `@/lib/domainMove`.
 */
export function MovePageClient({ locale }: { locale: Locale }) {
  const copy = getDictionary(locale).domainMove;
  const [backup, setBackup] = useState<Backup | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function move() {
      const returnTo = parseReturnUrl(new URLSearchParams(window.location.search).get("to"));
      const fallback = new URL(localeHref(locale, "/app"), canonicalOrigin()).toString();
      if (!returnTo || window.location.origin === canonicalOrigin()) {
        window.location.replace(returnTo?.toString() ?? fallback);
        return;
      }

      try {
        const payload = await collectMovePayload();
        if (!isEmptyPayload(payload)) {
          const target = `${returnTo}#${MOVE_FRAGMENT_KEY}=${await encodeMovePayload(payload)}`;
          if (target.length <= MAX_MOVE_URL_LENGTH) {
            window.location.replace(target);
            return;
          }

          const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
          if (!cancelled) setBackup({ href: URL.createObjectURL(blob), continueTo: returnTo.toString() });
          return;
        }
      } catch (error) {
        console.error("Failed to read the workspace to move", error);
      }

      window.location.replace(returnTo.toString());
    }

    void move();
    return () => {
      cancelled = true;
    };
  }, [locale]);

  return (
    <div className="flex h-full min-h-screen flex-col items-center justify-center gap-4 bg-background px-6 text-center text-foreground">
      {backup ? (
        <>
          <h1 className="text-lg font-semibold">{copy.tooLargeTitle}</h1>
          <p className="max-w-md text-sm text-ink/50">{copy.tooLargeDescription}</p>
          <div className="flex gap-2">
            <a
              href={backup.href}
              download="klipcode-backup.json"
              className="rounded-md bg-ink/10 px-4 py-2 text-sm text-ink/80 transition-colors hover:bg-ink/15"
            >
              {copy.download}
            </a>
            <a
              href={backup.continueTo}
              className="rounded-md px-4 py-2 text-sm text-ink/60 transition-colors hover:text-ink/80"
            >
              {copy.continue}
            </a>
          </div>
        </>
      ) : (
        <p className="flex items-center gap-2 text-sm text-ink/50">
          <Spinner />
          {copy.moving}
        </p>
      )}
    </div>
  );
}
