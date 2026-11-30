// Types for what build/perl-runtime.ts adds to `@sandbox-workers/perl`.
export {}

declare module '@sandbox-workers/perl' {
  /** A directory of the in-memory file system: name → file or directory. */
  export type PerlDirectory = Map<string, { data: Uint8Array } | { contents: PerlDirectory }>

  export type PerlResult = ({ ok: true; value: string } | { ok: false; error: string }) & {
    stdout: string
    stderr: string
  }

  export type Perl = {
    /** The content of /app. Reflects what Perl wrote, if the mount is writable. */
    root: PerlDirectory
    /** Evaluates Perl source in the running interpreter and returns the value of its last expression. */
    evaluate(code: string): PerlResult
  }

  /** Starts a Perl interpreter with `files` mounted at /app. `fuel` limits how much each evaluate() may execute. */
  export function bootPerl(options: {
    files: Record<string, Uint8Array>
    writable: boolean
    fuel: number
  }): Perl
}
