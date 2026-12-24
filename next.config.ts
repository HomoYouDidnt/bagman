import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  distDir: process.env.NEXT_DIST_DIR || ".next", // a production build can sit beside the running dev server
  serverExternalPackages: ["pg"],
  // The desktop app ships a self-contained server (BAGMAN_STANDALONE=1 npm run build); the usual build is unchanged.
  ...(process.env.BAGMAN_STANDALONE === "1" ? { output: "standalone" as const, images: { unoptimized: true } } : {}),
  // Keep pages you visited for 3 min, so going back or switching tabs is instant. Every edit calls router.refresh(),
  // which drops the cache, so changes still show at once.
  experimental: { staleTimes: { dynamic: 180 } },
  // Pages that are gone, so old links, bookmarks and saved plan links still land somewhere. "Use your real bank": the
  // setup assistant's key step. For you (2026-10-23) and Optimize (2026-12-24): folded into the money plan, which now
  // holds the money profile. Bonuses and Cards (card sign-up offers, cut 2026-12-24): the plan, and Accounts for your cards.
  redirects: async () => [
    { source: "/go-live", destination: "/welcome?step=keys", permanent: false },
    { source: "/insights", destination: "/plan", permanent: false },
    { source: "/optimize", destination: "/plan#profile", permanent: false },
    { source: "/bonuses", destination: "/plan", permanent: false },
    { source: "/cards", destination: "/accounts", permanent: false },
  ],
};

export default nextConfig;
