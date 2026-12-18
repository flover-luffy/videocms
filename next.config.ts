import type { NextConfig } from "next";

const allowedOrigins = (
  process.env.API_ALLOWED_ORIGINS ||
  process.env.ALLOWED_ORIGINS ||
  "http://localhost:3000"
)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  // 生产环境绝对禁止忽略类型报错
  typescript: { ignoreBuildErrors: false },
  // Docker 部署必须：生成独立运行产物
  output: "standalone",
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "image.tmdb.org",
        pathname: "/t/p/**",
      },
    ],
  },
  experimental: {
    serverActions: {
      allowedOrigins,
    },
  },
  async headers() {
    const headers = [
      {
        // 全局基础安全响应头（静态资源等不经过 proxy.ts 的路径兜底）
        // 动态 nonce CSP 统一由 src/lib/security-headers.ts (via src/proxy.ts) 输出
        // API CORS 统一由 src/proxy.ts 输出
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-XSS-Protection", value: "1; mode=block" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value:
              "geolocation=(), microphone=(), camera=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()",
          },
        ],
      },
      {
        // 播放页面：启用 Cross-Origin-Isolated，使 SharedArrayBuffer 可用。
        // COEP credentialless（Chrome 96+）比 require-corp 更宽松：
        // 不要求第三方资源（如 AList 视频流）携带 CORP 头。
        source: "/play/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
        ],
      },
      {
        // 静态资源的长期缓存
        source: "/static/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        ],
      },
      {
        // 图片的缓存策略
        source: "/images/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
        ],
      },
      {
        // 媒体库的缓存策略
        source: "/library/:path*",
        headers: [
          { key: "Cache-Control", value: "private, max-age=3600, stale-while-revalidate=86400" },
        ],
      },
      {
        // 搜索结果的短期缓存
        source: "/search/:path*",
        headers: [
          { key: "Cache-Control", value: "private, max-age=300" },
        ],
      },
    ];

    return headers;
  },

};

export default nextConfig;
