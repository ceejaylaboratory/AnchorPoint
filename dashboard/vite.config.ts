/// <reference types="vitest" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function readPackageVersion(): string {
  try {
    const pkgPath = resolve(__dirname, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const version = readPackageVersion()
  const environment = process.env.SENTRY_ENVIRONMENT || mode

  return {
    define: {
      __SENTRY_RELEASE__: JSON.stringify(`dashboard@${version}`),
      __SENTRY_ENVIRONMENT__: JSON.stringify(environment),
    },
    plugins: [react()],
    server: {
      port: 3000,
      proxy: {
        '/api': {
          target: 'http://localhost:3001',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, '')
        }
      }
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules')) {
              if (
                id.includes('recharts') ||
                id.includes('chart.js') ||
                id.includes('d3-') ||
                id.includes('victory')
              ) {
                return 'vendor-charts';
              }
              if (
                id.includes('@stellar') ||
                id.includes('@creit.tech') ||
                id.includes('@albedo-link')
              ) {
                return 'vendor-stellar';
              }
              if (
                id.includes('lucide-react') ||
                id.includes('framer-motion') ||
                id.includes('@tanstack/react-virtual')
              ) {
                return 'vendor-ui';
              }
            }
          },
        },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: './src/test/setup.ts',
    }
  }
})