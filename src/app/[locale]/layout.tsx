import { Geist, Geist_Mono } from "next/font/google";
import { CloudClientProvider } from "@/components/CloudClientProvider";
import { ServiceWorkerRegistration } from "@/components/ServiceWorkerRegistration";
import { Telemetry } from "@/components/Telemetry";
import { ASIDE_WIDTH_INIT_SCRIPT } from "@/lib/asideWidth";
import { THEME_INIT_SCRIPT } from "@/lib/theme";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export async function generateStaticParams() {
  return [{ locale: "en" }, { locale: "es" }];
}

// Canonical/hreflang and Open Graph/Twitter metadata are page-specific (they
// must point at the page's own URL, not the locale root) so each page under
// this layout defines its own via generateMetadata + buildPageMetadata.

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;

  return (
    <html
      lang={locale}
      data-theme="dark"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <link rel="describedby" href="https://klipcode.4oli.com/llms.txt" />
      </head>
      <body className="h-full bg-background text-foreground">
        {/* Applies the stored theme before the body paints to avoid a flash of
            the wrong surface. Mirrors readTheme()/applyTheme() in lib/theme.ts. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        {/* Same idea for the aside's stored width: applied before the panel
            paints so it never animates out from the default on every load. */}
        <script dangerouslySetInnerHTML={{ __html: ASIDE_WIDTH_INIT_SCRIPT }} />
        <CloudClientProvider>{children}</CloudClientProvider>
        <ServiceWorkerRegistration />
        <Telemetry />
      </body>
    </html>
  );
}
