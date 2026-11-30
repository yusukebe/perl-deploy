// Types for the modules that only exist once the sandbox is built or loaded.

/** Perl sources are bundled as text (see `pack` in vite.config.ts). */
declare module '*.pl' {
  const source: string
  export default source
}

/** The app this sandbox runs. The server writes it when it loads the sandbox (src/server/sandbox.ts). */
declare module '*/app.json' {
  const app: {
    /** Path → file content in base64. */
    files: Record<string, string>
    entry: string
    cgi: boolean
    /** Seconds to add to UTC for Perl's localtime(), or null. */
    utcOffset: number | null
  }
  export default app
}
