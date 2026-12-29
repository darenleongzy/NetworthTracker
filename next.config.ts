import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: { serverActions: { bodySizeLimit: "3mb" } },
  transpilePackages: [
    "@track-my-worth/domain",
    "@track-my-worth/api-client",
    "@track-my-worth/config",
  ],
};

export default nextConfig;
