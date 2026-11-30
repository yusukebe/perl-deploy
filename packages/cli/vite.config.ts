import { defineConfig } from 'vite-plus'

// `vp pack` bundles the command into one file, dist/cli.mjs
export default defineConfig({
  pack: {
    entry: { cli: 'src/index.ts' },
    platform: 'node',
    target: 'node20',
    dts: false,
  },
})
