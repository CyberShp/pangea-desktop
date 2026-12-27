import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolve } from 'node:path'

// Keep the integration build out of the Windows distribution and its 0.1 profile.
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'rc4/native/out/main',
      rollupOptions: {
        input: { index: resolve('src/main/rc4.ts') },
        output: { format: 'es', entryFileNames: '[name].js' }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'rc4/native/out/preload',
      rollupOptions: {
        input: { index: resolve('src/preload/rc4.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  }
})
