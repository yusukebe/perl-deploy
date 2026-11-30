// Which server the CLI talks to, how it identifies itself, and the HTTP calls themselves.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const CONFIG_DIR = join(homedir(), '.config', 'perl-deploy')
/** `{ "url": ..., "token": ... }`. The environment variables PERL_DEPLOY_URL and PERL_DEPLOY_TOKEN win over it. */
export const CONFIG_FILE = join(CONFIG_DIR, 'config.json')

export type Server = {
  /** The base URL, without a trailing slash. */
  url: string
  /** The value of the Authorization header. */
  authorization: string
  /** Where `url` came from, for error messages. */
  from: string
}

function readJson<T>(path: string): Partial<T> {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
}

export function loadServer(): Server {
  const config = readJson<{ url: string; token: string }>(CONFIG_FILE)
  const url = (process.env.PERL_DEPLOY_URL ?? config.url ?? 'https://perl-deploy.dev').replace(
    /\/+$/,
    ''
  )
  const from = process.env.PERL_DEPLOY_URL
    ? 'the PERL_DEPLOY_URL environment variable'
    : config.url
      ? CONFIG_FILE
      : 'the default'
  const token = process.env.PERL_DEPLOY_TOKEN ?? config.token
  return { url, from, authorization: token ? `Bearer ${token}` : `Guest ${guestId()}` }
}

/**
 * Without a token, the CLI introduces itself with a random ID that it keeps on this machine.
 * A server may accept that and let the ID manage the apps it deployed (perl-deploy.dev has done so).
 * The server in this repository does not: it always asks for a token.
 */
function guestId(): string {
  const file = join(CONFIG_DIR, 'guest.json')
  const saved = readJson<{ id: string }>(file).id
  if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved
  const id = randomBytes(16).toString('hex')
  writeJson(file, { id })
  return id
}

// Node tries IPv4 and IPv6 in turn and gives each attempt 250 ms. On a slow link (conference Wi-Fi,
// tethering) no attempt makes it in time and the connection fails. Give them longer
setDefaultAutoSelectFamilyAttemptTimeout?.(2500)

const RETRY_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
])
const errorCode = (error: unknown): string | undefined =>
  (error as { cause?: { code?: string } }).cause?.code

/** Calls the server's API and returns the JSON it answers with. Throws with the server's error message. */
export async function call<T>(
  server: Server,
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  const init = {
    method,
    headers: {
      authorization: server.authorization,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }
  let response: Response
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetch(server.url + path, init)
      break
    } catch (error) {
      // Failing to connect means the request never arrived, so trying again cannot run it twice
      if (attempt < 3 && RETRY_CODES.has(errorCode(error) ?? '')) {
        await new Promise((done) => setTimeout(done, 400 * attempt))
        continue
      }
      // Node only says "fetch failed". Add where we tried to connect and why it failed
      throw new Error(
        `Cannot connect to ${server.url} (${errorCode(error) ?? (error as Error).message})\n  The URL comes from ${server.from}`
      )
    }
  }
  const result = (await response
    .json()
    .catch(() => ({ error: `HTTP ${response.status}` }))) as T & { error?: string }
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`)
  return result
}

// Which directory each app was deployed from, on this machine. Deploying from the same place to the same
// name is an update. Anything else that hits an existing name asks first (see chooseName in deploy.ts)
const ORIGINS_FILE = join(CONFIG_DIR, 'apps.json')
const originKey = (server: Server, name: string) => `${server.url} ${name}`

export const origin = (server: Server, name: string): string | undefined =>
  readJson<Record<string, string>>(ORIGINS_FILE)[originKey(server, name)]

/** Remembers (or with no `source`, forgets) where an app was deployed from. */
export function setOrigin(server: Server, name: string, source?: string) {
  const origins = readJson<Record<string, string>>(ORIGINS_FILE)
  if (source) origins[originKey(server, name)] = source
  else delete origins[originKey(server, name)]
  try {
    writeJson(ORIGINS_FILE, origins)
  } catch {
    // Not being able to write this only costs one extra question next time
  }
}
