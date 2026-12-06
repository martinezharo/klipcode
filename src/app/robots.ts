import type { MetadataRoute } from "next";
import { siteUrl } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/api/", "/app", "/es/app", "/move", "/es/move"],
    },
    sitemap: `${siteUrl}/sitemap.xml`,
  };
}
