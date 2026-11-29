import { defineConfig } from 'vite';

export default defineConfig({
  // The package is loaded from a local path inside the Even app.
  base: './',
  server: { port: 5173, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', sourcemap: false },
});
