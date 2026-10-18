import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // The coordinator image runs the traced standalone server; pnpm installs dependencies
  // at the workspace root, so trace from there.
  output: "standalone",
  outputFileTracingRoot: fileURLToPath(new URL("..", import.meta.url)),
  // The console serves no optimized images; keep sharp's native binaries out of the image.
  images: { unoptimized: true },
  outputFileTracingExcludes: {
    "*": ["../node_modules/.pnpm/sharp@*/**", "../node_modules/.pnpm/@img+*/**"],
  },
};

export default nextConfig;
