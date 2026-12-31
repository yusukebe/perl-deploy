import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite-plus'

// Use the same imports in TypeScript as in a normal Worker. The Dynamic Worker
// resolves them from the modules supplied by modulesFor(perl).
const enginePaths = {
  '@sandbox-engines/core': './sandbox-engines/core/index.js',
  '@sandbox-engines/perl': './sandbox-engines/perl/index.js',
}

export default defineConfig({
  // `vp dev` and `vp build`: the Worker (src/index.ts), described in wrangler.jsonc
  plugins: [cloudflare()],
  // Let the Cloudflare plugin load stdlib.bin during development.
  environments: {
    perl_deploy: { optimizeDeps: { exclude: ['@sandbox-engines/perl/bundle'] } },
  },

  // `vp pack`, which runs first: the sandbox (src/sandbox/). The Worker loads it into a Dynamic Worker
  // as a string, dist/sandbox.js, and supplies the engine modules and app.json at runtime.
  pack: {
    entry: { sandbox: 'src/sandbox/index.ts' },
    platform: 'neutral',
    target: 'esnext',
    dts: false,
    outExtensions: () => ({ js: '.js' }),
    loader: { '.pl': 'text' },
    inputOptions: { makeAbsoluteExternalsRelative: false },
    outputOptions: { paths: enginePaths },
    deps: {
      onlyBundle: false,
      neverBundle: ['cloudflare:workers', './app.json', ...Object.keys(enginePaths)],
    },
  },
})
