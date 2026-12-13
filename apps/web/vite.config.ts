import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Relative asset paths, so the same build works at a domain root or under a preview path.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: true, target: 'es2022' },
  test: { environment: 'jsdom' },
});
