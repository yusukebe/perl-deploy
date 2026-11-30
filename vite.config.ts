import { defineConfig } from 'vite-plus'

// What the whole repository shares: `vp check` (format, lint, types) and `vp test`.
// Each package has its own vite.config.ts for building.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    // The first deploy starts Perl from cold, which takes several seconds on a CI runner
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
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
