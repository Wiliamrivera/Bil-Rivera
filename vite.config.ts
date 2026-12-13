import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

export default defineConfig(() => {
  const hmrDisabled = process.env.DISABLE_HMR === 'true';

  return {
    plugins: [
      ...(hmrDisabled
        ? [
            {
              name: 'rivera-disable-hmr-pwa-dev-guard',
              apply: 'serve' as const,
              configureServer(server: {
                middlewares: {
                  use: (
                    fn: (
                      req: { url?: string },
                      res: {
                        statusCode: number;
                        setHeader: (k: string, v: string) => void;
                        end: (body: string) => void;
                      },
                      next: () => void
                    ) => void
                  ) => void;
                };
              }) {
                server.middlewares.use((req, res, next) => {
                  const rawUrl = req.url || '';
                  const pathname = rawUrl.split('?')[0];
                  if (pathname === '/@vite-plugin-pwa/pwa-entry-point-loaded') {
                    res.statusCode = 200;
                    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                    res.setHeader('Cache-Control', 'no-store');
                    res.end('export default function registerDevSW() {}\n');
                    return;
                  }
                  if (pathname === '/dev-sw.js') {
                    res.statusCode = 200;
                    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                    res.setHeader('Cache-Control', 'no-store');
                    res.end(`self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    await self.registration.unregister();
  })());
});
`);
                    return;
                  }
                  next();
                });
              },
            },
          ]
        : []),
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        manifestFilename: 'manifest-v13.webmanifest',
        includeAssets: [],
        manifest: {
          id: '/?pwa=13',
          name: 'Rivera V/S Player',
          short_name: 'Rivera V/S',
          lang: 'pt-BR',
          description:
            'Estúdio prático para shows ao vivo e ensaios com controle de Pitch, BPM e volumes L/R independentes.',
          theme_color: '#000000',
          background_color: '#000000',
          display: 'standalone',
          orientation: 'any',
          start_url: '/?pwa=13',
          scope: '/',
          icons: [
            {
              src: '/icon-192-v12.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/icon-512-v12.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/icon-maskable-512-v12.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          cleanupOutdatedCaches: true,
          skipWaiting: true,
          clientsClaim: true,
          navigateFallback: '/index.html',
          navigateFallbackDenylist: [/^\/api\//, /^\/privacy\.html$/, /^\/site\.html$/],
          dontCacheBustURLsMatching: /assets\/.*-[^/]+\.(js|css|woff2)$/i,
          ignoreURLParametersMatching: [/^utm_/, /^fbclid$/, /^pwa$/, /^install$/],
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2,mp4,jpg,jpeg,webp}'],
          globIgnores: ['assets/aistudio/*.jpg', 'src/assets/**'],
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          runtimeCaching: [
            {
              urlPattern: ({ sameOrigin, url, request }) =>
                sameOrigin &&
                request.method === 'GET' &&
                request.mode !== 'navigate' &&
                !url.pathname.endsWith('.html') &&
                !url.pathname.endsWith('.webmanifest') &&
                !url.pathname.endsWith('/sw.js') &&
                !url.pathname.endsWith('/dev-sw.js') &&
                !url.pathname.includes('workbox-'),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'rivera-app-runtime-v40',
                expiration: {
                  maxEntries: 250,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: process.env.DISABLE_HMR !== 'true',
          type: 'module',
          navigateFallback: 'index.html',
        },
      }),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    css: {
      lightningcss: {
        targets: {
          chrome: 109 << 16,
          firefox: 115 << 16,
          safari: 15 << 16,
        },
      },
    },
    build: {
      target: ['es2020', 'chrome109', 'firefox115', 'safari15'],
      cssTarget: ['chrome109', 'firefox115', 'safari15'],
      cssMinify: 'lightningcss' as const,
      rolldownOptions: {
        input: {
          main: path.resolve(import.meta.dirname, 'index.html'),
          site: path.resolve(import.meta.dirname, 'site.html'),
          privacy: path.resolve(import.meta.dirname, 'privacy.html'),
        },
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
                priority: 30,
              },
              {
                name: 'vendor-icons',
                test: /node_modules[\\/]lucide-react[\\/]/,
                priority: 20,
              },
              {
                name: 'vendor-fonts',
                test: /node_modules[\\/]@fontsource[\\/]/,
                priority: 15,
              },
              {
                name: 'vendor-pwa',
                test: /node_modules[\\/]workbox-window[\\/]/,
                priority: 10,
              },
            ],
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
