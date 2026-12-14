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
  // The old "Use your real bank" page: the setup assistant's key step does it now.
  redirects: async () => [{ source: "/go-live", destination: "/welcome?step=keys", permanent: false }],
};

export default nextConfig;
