import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  plugins: [cloudflareTest({ config: true })],
  test: { include: ['tests/**/*.test.ts'] },
});
