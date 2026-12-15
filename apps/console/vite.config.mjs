import { defineConfig } from "vite";

const apiTarget = process.env.PM_API_TARGET ?? "http://127.0.0.1:3000";

export default defineConfig({
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    strictPort: true,
    proxy: {
      "/v1": {
        target: apiTarget,
        // 本地生产服务只接受与自身同源的 Host/Origin（apps/server/src/local-production.ts）。
        changeOrigin: true,
        headers: { origin: apiTarget },
      },
    },
  },
});
