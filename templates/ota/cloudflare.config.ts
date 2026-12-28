import { bindings, defineConfig } from 'cf/config';
import * as entrypoint from './worker/index.ts' with { type: 'cf-worker' };

const accountId = process.env.CF_ACCOUNT_ID ?? 'YOUR_CLOUDFLARE_ACCOUNT_ID';
const domain = process.env.OTA_DOMAIN ?? 'ota.example.com';
const workerName = process.env.OTA_WORKER_NAME ?? 'ios-ota-installer';

export default defineConfig({
  accountId,
  worker: {
    name: workerName,
    entrypoint,
    compatibilityDate: '2026-12-28',
    domains: [domain],
    assets: {
      runWorkerFirst: true,
      notFoundHandling: 'none',
      htmlHandling: 'none',
    },
    env: {
      ASSETS: bindings.assets(),
      OTA_PASSCODE: bindings.secret(),
      OTA_SIGNING_SECRET: bindings.secret(),
    },
    observability: {
      enabled: true,
      headSamplingRate: 1,
      logs: {
        enabled: true,
        persist: true,
        invocationLogs: true,
      },
      traces: {
        enabled: true,
        persist: true,
      },
    },
  },
});
