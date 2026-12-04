import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwind()],
  cacheDir: 'node_modules/.vite-react',
  build: { target: 'safari16.4', outDir: 'dist-tauri' },
  worker: { format: 'es' },
})
