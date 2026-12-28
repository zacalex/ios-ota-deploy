import { defineConfig } from 'cf/config';

const accountId = process.env.CF_ACCOUNT_ID ?? 'YOUR_CLOUDFLARE_ACCOUNT_ID';
const domain = process.env.OTA_DOMAIN ?? 'ota.example.com';
const workerName = process.env.OTA_WORKER_NAME ?? 'ios-ota-installer';

// Assets-only Cloudflare Worker (no entrypoint script required).
// Deploy a prebuilt dist directory with: cf deploy <dist_dir>
export default defineConfig({
  accountId,
  worker: {
    name: workerName,
    compatibilityDate: '2026-12-27',
    domains: [domain],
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
