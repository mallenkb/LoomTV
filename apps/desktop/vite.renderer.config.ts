import { defineConfig, type Plugin } from 'vite-plus';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { z } from 'zod';
import { VIDEO_EMBED_ORIGINS } from './src/shared/externalPlayback';

const packageJsonPayload: unknown = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const packageJson = z.object({ version: z.string().optional() }).parse(packageJsonPayload);
const srcPath = fileURLToPath(new URL('./src', import.meta.url));
const require = createRequire(import.meta.url);
const reactRoot = path.dirname(require.resolve('react/package.json'));
const reactDomRoot = path.dirname(require.resolve('react-dom/package.json'));
const reactPath = (entry: string) => path.join(reactRoot, entry);
const reactDomPath = (entry: string) => path.join(reactDomRoot, entry);
const requestedRendererPort = Number.parseInt(process.env.LOOMTV_RENDERER_PORT || '', 10);
const rendererPort = Number.isInteger(requestedRendererPort) && requestedRendererPort > 0 && requestedRendererPort <= 65_535
  ? requestedRendererPort
  : 5187;

const devRendererCsp = [
  "default-src 'self' file: data: blob:",
  "script-src 'self' file: 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' file: 'unsafe-inline'",
  "img-src 'self' file: data: blob: http://127.0.0.1:* http://localhost:* https: loomtv: plexserver:",
  "media-src 'self' file: blob: http://127.0.0.1:* http://localhost:* https: loomtv: plexserver:",
  "connect-src 'self' file: http://127.0.0.1:* http://localhost:* https: loomtv: plexserver: ws://*:*",
  "font-src 'self' file: data:",
  "object-src 'none'",
  "base-uri 'none'",
  `frame-src 'self' loomtv://media-libraries ${VIDEO_EMBED_ORIGINS.join(' ')}`,
].join('; ');

const prodRendererCsp = [
  "default-src 'self' file: data: blob:",
  "script-src 'self' file:",
  "style-src 'self' file: 'unsafe-inline'",
  "img-src 'self' file: data: blob: http://127.0.0.1:* http://localhost:* https: loomtv: plexserver:",
  "media-src 'self' file: blob: http://127.0.0.1:* http://localhost:* https: loomtv: plexserver:",
  "connect-src 'self' file: http://127.0.0.1:* http://localhost:* https: loomtv: plexserver:",
  "font-src 'self' file: data:",
  "object-src 'none'",
  "base-uri 'none'",
  `frame-src 'self' loomtv://media-libraries ${VIDEO_EMBED_ORIGINS.join(' ')}`,
].join('; ');

function rendererCspPlugin(): Plugin {
  return {
    name: 'loomtv-renderer-csp',
    transformIndexHtml(html, ctx) {
      const csp = ctx.server ? devRendererCsp : prodRendererCsp;
      return html.replace(
        /<meta http-equiv="Content-Security-Policy" content="[^"]*" \/>/,
        `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
      );
    },
  };
}

// https://vitejs.dev/config
export default defineConfig({
  base: './',
  plugins: [rendererCspPlugin(), react()],
  build: {
    // hls.js is lazy-loaded as a self-contained playback runtime (~575 kB
    // minified in 1.7); keep the budget tight enough to catch growth elsewhere.
    // hls.js/light would fit but drops subtitles and alternate audio.
    chunkSizeWarningLimit: 590,
    emptyOutDir: false,
    outDir: '.vite/renderer/main_window',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/hls.js/')) return 'media-runtime';
          if (id.includes('/motion/')) return 'motion';
          if (id.includes('/lucide-react/')) return 'icons';
          if (/\/react(?:-dom|-router|-router-dom)?\//.test(id)) return 'react-runtime';
          return 'vendor';
        },
      },
    },
  },
  optimizeDeps: {
    entries: ['index.html'],
  },
  server: {
    // Use the same explicit loopback family for both the listener and the URL
    // Forge injects into Electron. On macOS, `localhost` can resolve to ::1
    // while Vite is listening on IPv4, allowing an unrelated IPv6 dev server
    // on the same port to appear inside LoomTV.
    host: '127.0.0.1',
    port: rendererPort,
    // Forge injects this exact address into the Electron main process. Never
    // move to another port silently, because another app may own the original
    // address and would then appear inside LoomTV.
    strictPort: true,
    // Compile the launch path while Electron is still starting, so the first
    // window does not wait for each module in turn.
    warmup: { clientFiles: ['./src/renderer.tsx', './src/App.tsx', './src/components/*.tsx', './src/contexts/*.tsx', './src/lib/*.ts'] },
    watch: {
      ignored: ['**/dist/**', '**/out/**', '**/.vite/**'],
    },
  },
  define: {
    'global': 'globalThis',
    '__APP_VERSION__': JSON.stringify(packageJson.version || 'dev'),
  },
  resolve: {
    alias: [
      { find: '@', replacement: srcPath },
      { find: /^react$/, replacement: reactPath('index.js') },
      { find: /^react\/jsx-runtime$/, replacement: reactPath('jsx-runtime.js') },
      { find: /^react\/jsx-dev-runtime$/, replacement: reactPath('jsx-dev-runtime.js') },
      { find: /^react-dom$/, replacement: reactDomPath('index.js') },
      { find: /^react-dom\/client$/, replacement: reactDomPath('client.js') },
    ],
    dedupe: ['react', 'react-dom'],
  },
});
