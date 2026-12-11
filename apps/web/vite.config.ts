import babel from '@rolldown/plugin-babel'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
  server: {
    port: 5173,
    strictPort: true,
    // Same origin in dev as in production (Caddy routes /api): no CORS, and the
    // session cookie just works. The API checks Origin against APP_ORIGIN.
    proxy: { '/api': { target: 'http://127.0.0.1:8080', changeOrigin: false } },
  },
  build: {
    // Written to dist for debugging, but not linked from the bundle, so the browser
    // (and anyone viewing the site) doesn't download the original source.
    sourcemap: 'hidden',
  },
})
