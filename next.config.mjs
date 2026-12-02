/** @type {import('next').NextConfig} */
export default {
  // Keep sharp out of the default serverless trace; MCP loads it only when
  // an image upload tool runs (lib/mcp/shrink.js).
  serverExternalPackages: ["sharp"],
  // api.tryresurface.com is not a page for people; keep it out of search so
  // it never competes with tryresurface.com for "Resurface" (2026-11-06).
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Robots-Tag", value: "noindex, nofollow" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ],
    }];
  },
  // The Claude connector's sign-in metadata has to live at a fixed
  // /.well-known address; the route that answers it is an ordinary one.
  async rewrites() {
    return [
      { source: "/.well-known/oauth-protected-resource", destination: "/api/oauth-resource" },
      { source: "/.well-known/oauth-protected-resource/:path*", destination: "/api/oauth-resource" },
    ];
  },
};
