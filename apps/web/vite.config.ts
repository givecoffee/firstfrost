import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), babel({ presets: [reactCompilerPreset()] }), tailwindcss()],
  server: {
    port: 5173,
    // Same origin in dev as in production (Caddy routes /api): no CORS, cookies just work.
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  build: {
    sourcemap: true,
  },
})
