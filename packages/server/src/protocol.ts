// What the CLI, the server and the sandbox say to each other.
//
//   CLI  ──HTTP──▶  server  ──fetch──▶  sandbox (a Dynamic Worker with Perl and one app)

/** The body of `PUT /__deploy/:name`. */
export type Bundle = {
  /** The file that returns the PSGI app, relative to the app directory. Empty for CGI. */
  entry: string
  /** Path → file content in base64. */
  files: Record<string, string>
  /** Run the `*.cgi` files as they are. */
  cgi?: boolean
  /** Keep the files that Perl writes. Always on for CGI. */
  persist?: boolean
}

/** The response of `PUT /__deploy/:name`. */
export type Deployed = {
  name: string
  version: number
  url: string
  /** Set when the app was deployed but failed to load. */
  error?: string
  /** A message the server wants the CLI to show. */
  notice?: string
}

/** One row of `GET /__apps`. */
export type AppInfo = {
  name: string
  url: string
  version: number
  files: number
  bytes: number
  hits: number
  deployedAt: number
  lastAccessAt: number | null
  failing: boolean
}

/** One row of `GET /__logs/:name`. */
export type LogEntry = {
  id: number
  at: number
  method: string
  path: string
  status: number
  ms: number
  error: string | null
  output: string | null
}

/** App names become subdomains. */
export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/

// Headers between the server and the sandbox. None of them reaches the app or the visitor.

/** Server → sandbox: the path prefix the app is served under (`/~name`, or empty on a subdomain). */
export const BASE_HEADER = 'x-perl-deploy-base'
/** Server → sandbox: load the app, but do not call it. */
export const CHECK_HEADER = 'x-perl-deploy-check'
/** Sandbox → server: the Perl error behind a 500 response. */
export const ERROR_HEADER = 'x-perl-deploy-error'
/** Sandbox → server: what Perl printed to STDERR (`warn`) during the request. */
export const OUTPUT_HEADER = 'x-perl-deploy-output'
