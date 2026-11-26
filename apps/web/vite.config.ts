import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the UI runs on Vite and proxies /api to the daemon. The proxy
// authenticates with the token from the daemon's discovery file and presents
// itself as same-origin, so the daemon's Host/Origin checks stay strict.
function daemon() {
  const file = join(process.env.HB_HOME ?? join(homedir(), '.hostbridge'), 'daemon.json');
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as { port: number; token: string };
  } catch {
    return { port: Number(process.env.HB_PORT ?? 7420), token: '' };
  }
}

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${daemon().port}`,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (req) => {
            const { port, token } = daemon();
            req.setHeader('authorization', `Bearer ${token}`);
            req.setHeader('host', `127.0.0.1:${port}`);
            req.removeHeader('origin');
            req.removeHeader('cookie');
          });
        },
      },
    },
  },
});
