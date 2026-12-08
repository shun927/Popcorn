import { cloudflare } from '@cloudflare/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => {
  const rehearsal = mode === 'rehearsal';
  const rehearsalHost = process.env.POPCORN_REHEARSAL_HOST;
  const shareUrl = rehearsal && process.env.POPCORN_REHEARSAL_ORIGIN
    ? new URL(process.env.POPCORN_REHEARSAL_ORIGIN) : undefined;
  if (shareUrl && !['http:', 'https:'].includes(shareUrl.protocol)) {
    throw new Error('POPCORN_REHEARSAL_ORIGIN must be an HTTP or HTTPS URL');
  }

  return {
    define: { 'import.meta.env.POPCORN_REHEARSAL_ORIGIN': JSON.stringify(shareUrl?.origin ?? '') },
    plugins: [react(), cloudflare(rehearsal ? {
      persistState: { path: '.cloudflare/rehearsal-state' },
      inspectorPort: false,
    } : undefined)],
    server: { host: 'localhost', port: 5173, strictPort: true },
    preview: rehearsal ? {
      host: '127.0.0.1',
      port: 4173,
      strictPort: true,
      allowedHosts: [...new Set([rehearsalHost, shareUrl?.hostname].filter(host => host !== undefined))],
    } : undefined,
  };
});
