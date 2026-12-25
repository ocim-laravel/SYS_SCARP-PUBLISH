import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Frontend dev server: http://localhost:5173
// Semua request /api diteruskan ke backend Express di http://127.0.0.1:4000
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true,
        timeout: 0,
        proxyTimeout: 0
      }
    }
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
});
