import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite-plus'
import { patchPerlRuntime } from './build/perl-runtime'

export default defineConfig({
  // `vp dev` and `vp build`: the server (src/server/), a Cloudflare Worker described in wrangler.jsonc
  plugins: [cloudflare()],

  // `vp pack`: the two things that are built ahead of the server
  pack: [
    // The CLI, published to npm as `perl-deploy`
    {
      entry: { cli: 'src/cli/index.ts' },
      platform: 'node',
      target: 'node20',
      dts: false,
    },
    // The sandbox, which the server loads into a Dynamic Worker as a string (dist/sandbox.js).
    // The plugin patches the Perl runtime and puts Perl itself (engine.bin, stdlib.bin) next to it
    {
      entry: { sandbox: 'src/sandbox/index.ts' },
      platform: 'neutral',
      target: 'esnext',
      dts: false,
      clean: false,
      outExtensions: () => ({ js: '.js' }),
      plugins: [patchPerlRuntime()],
      loader: { '.pl': 'text' },
      deps: { onlyBundle: false, neverBundle: ['cloudflare:workers'] },
    },
  ],

  test: { include: ['test/**/*.test.ts'] },
  fmt: {
    printWidth: 100,
    trailingComma: 'es5',
    tabWidth: 2,
    semi: false,
    singleQuote: true,
    jsxSingleQuote: true,
    endOfLine: 'lf',
  },
})
