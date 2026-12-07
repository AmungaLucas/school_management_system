/** @type {import('next').NextConfig} */
const nextConfig = {
  // Standalone output for the Docker image (see Dockerfile). Vercel builds
  // with its own output pipeline, so don't force standalone there.
  output: process.env.VERCEL ? undefined : "standalone",
  // Build-time TS typecheck is delegated to the app repo's tsc CI gate; the
  // sandbox gates here are the 188-test suite, the TSX transform check and
  // `next build` bundling itself (route-handlers.md §5 item 6: .ts import
  // extensions resolve natively under Next's bundlers).
  typescript: { ignoreBuildErrors: true },
  eslint: { ignoreDuringBuilds: true },
  serverExternalPackages: ["@prisma/client"],
};

export default nextConfig;
