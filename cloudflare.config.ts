import { bindings, defineConfig, exports } from 'cf/config';
import * as entrypoint from './server/index.ts' with { type: 'cf-worker' };

export default defineConfig(({ mode }) => {
  const local = mode === 'development' || mode === 'test' || mode === 'rehearsal';

  return {
    worker: {
      name: 'popcorn',
      entrypoint,
      compatibilityDate: '2026-11-27',
      compatibilityFlags: ['nodejs_compat'],
      assets: {
        notFoundHandling: 'single-page-application',
        runWorkerFirst: ['/api/*'],
      },
      exports: { Room: exports.durableObject({ storage: 'sqlite' }) },
      env: {
        LOCAL_MODE: bindings.text(local ? 'true' : 'false'),
        RTK_ACCOUNT_ID: bindings.secret(),
        RTK_APP_ID: bindings.secret(),
        RTK_API_TOKEN: bindings.secret(),
        RTK_HOST_PRESET: bindings.secret(),
        RTK_VIEWER_PRESET: bindings.secret(),
      },
    },
  };
});
