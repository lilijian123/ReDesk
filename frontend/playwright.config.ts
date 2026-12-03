import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  use: { baseURL: 'http://127.0.0.1:1420', channel: process.env.PLAYWRIGHT_CHANNEL || undefined },
  webServer: {
    command: 'npm run react:dev',
    url: 'http://127.0.0.1:1420/',
    reuseExistingServer: !process.env.CI,
  },
})
