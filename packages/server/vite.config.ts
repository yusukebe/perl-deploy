import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite-plus'
import { patchPerlRuntime } from './build/perl-runtime'

export default defineConfig({
  // `vp dev` and `vp build`: the Worker (src/index.ts), described in wrangler.jsonc
  plugins: [cloudflare()],

  // `vp pack`, which runs first: the sandbox (src/sandbox/). The Worker loads it into a Dynamic Worker
  // as a string, dist/sandbox.js. The plugin patches the Perl runtime and puts Perl itself
  // (engine.bin, stdlib.bin) next to it
  pack: {
    entry: { sandbox: 'src/sandbox/index.ts' },
    platform: 'neutral',
    target: 'esnext',
    dts: false,
    outExtensions: () => ({ js: '.js' }),
    plugins: [patchPerlRuntime()],
    loader: { '.pl': 'text' },
    deps: { onlyBundle: false, neverBundle: ['cloudflare:workers'] },
  },
})
