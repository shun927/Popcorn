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
      exports: {
        Room: exports.durableObject({ storage: 'sqlite' }),
        Quota: exports.durableObject({ storage: 'sqlite' }),
      },
      env: {
        LOCAL_MODE: bindings.text(local ? 'true' : 'false'),
        ROOM_DURATION_MINUTES: bindings.text(process.env.POPCORN_ROOM_DURATION_MINUTES ?? '60'),
        MAX_VIEWER_SESSIONS: bindings.text(process.env.POPCORN_MAX_VIEWER_SESSIONS ?? '10'),
        MAX_POSTER_SESSIONS: bindings.text(process.env.POPCORN_MAX_POSTER_SESSIONS ?? '100'),
        MONTHLY_PARTICIPANT_MINUTES_CAP: bindings.text(process.env.POPCORN_MONTHLY_CAP ?? '8000'),
        DAILY_PARTICIPANT_MINUTES_CAP: bindings.text(process.env.POPCORN_DAILY_CAP ?? '1200'),
        MAX_CONCURRENT_ROOMS: bindings.text(process.env.POPCORN_MAX_CONCURRENT_ROOMS ?? '2'),
        MAX_ROOMS_PER_IP_PER_DAY: bindings.text(process.env.POPCORN_MAX_ROOMS_PER_IP_PER_DAY ?? '2'),
        TURNSTILE_SITE_KEY: bindings.text(process.env.POPCORN_TURNSTILE_SITE_KEY ?? ''),
        TURNSTILE_HOSTNAMES: bindings.text(process.env.POPCORN_TURNSTILE_HOSTNAMES ?? ''),
        REPORT_URL: bindings.text(process.env.POPCORN_REPORT_URL ?? ''),
        RTK_ACCOUNT_ID: bindings.secret(),
        RTK_APP_ID: bindings.secret(),
        RTK_API_TOKEN: bindings.secret(),
        RTK_HOST_PRESET: bindings.secret(),
        RTK_VIEWER_PRESET: bindings.secret(),
        HOST_PASSCODE: bindings.secret(),
        TURNSTILE_SECRET: bindings.secret(),
        ADMIN_API_TOKEN: bindings.secret(),
      },
    },
  };
});
