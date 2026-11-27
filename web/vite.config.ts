import { readFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

/**
 * For `vite preview` only (the end-to-end test): serve the same Content-Security-Policy as
 * the nginx template, with `E2E_CSP_CONNECT` as the allowed RPC origin.
 */
function previewHeaders(): Record<string, string> {
  const connect = process.env.E2E_CSP_CONNECT
  if (connect === undefined) return {}
  const template = readFileSync(new URL('./nginx/default.conf.template', import.meta.url), 'utf8')
  const policy = /add_header Content-Security-Policy "([^"]+)"/.exec(template)?.[1]
  if (policy === undefined) throw new Error('no Content-Security-Policy in nginx/default.conf.template')
  return { 'Content-Security-Policy': policy.replace('${CSP_CONNECT_SRC}', connect) }
}

export default defineConfig({
  plugins: [react()],
  build: { target: 'es2023', sourcemap: false, chunkSizeWarningLimit: 900 },
  server: { port: 5173 },
  preview: { port: 4173, headers: previewHeaders() },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
