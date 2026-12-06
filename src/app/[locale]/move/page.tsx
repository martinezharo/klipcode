import type { Metadata } from "next";
import { MovePageClient } from "@/components/MovePageClient";
import { isLocale } from "@/lib/locale";

// Served on the legacy domain only, as one step of the domain move.
export const metadata: Metadata = {
  title: "KlipCode",
  robots: { index: false, follow: false },
};

export default async function MovePage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  return <MovePageClient locale={isLocale(locale) ? locale : "en"} />;
}
