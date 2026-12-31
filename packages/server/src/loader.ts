// Loads the sandbox (src/sandbox/) for one app as a Dynamic Worker.
import { encodeBase64 } from 'hono/utils/encode'
import { modulesFor } from '@sandbox-engines/cloudflare/dynamic-workers'
import { bundle as perl } from '@sandbox-engines/perl/bundle'
import sandboxJs from '../dist/sandbox.js?raw'
import type { AppMeta, StoredApp } from './app-store'
import type { Env } from './env'

// Perl modules that CGI apps get for free (CGI.pm and friends, see vendor/README.md).
const VENDOR = import.meta.glob<string>('../vendor/perl5/**/*.pm', {
  query: '?raw',
  import: 'default',
  eager: true,
})

/**
 * The vendored modules as app files (path → base64). Apps see them under /app/.perl-deploy/lib.
 * The directory starts with a dot, so it is never served over HTTP.
 */
function vendorFiles(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(VENDOR).map(([path, source]) => [
      path.replace(/^.*\/vendor\/perl5\//, '.perl-deploy/lib/'),
      encodeBase64(new TextEncoder().encode(source).buffer),
    ])
  )
}

/** A short hash of a string (FNV-1a). */
function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(16)
}

// The published Perl bundle (including its pinned core) is separate from sandbox.js.
const SANDBOX_HASH = hash(sandboxJs + perl.version)

/**
 * Identifies the code and settings that every sandbox is started with.
 * It changes when the server is deployed with a new sandbox or another time zone.
 */
export const codeId = (env: Env) => `${SANDBOX_HASH}${env.UTC_OFFSET ?? ''}`

/** `UTC_OFFSET` ("+09:00") in seconds. Null when it is not set, which leaves Perl's localtime() at UTC. */
function utcOffset(env: Env): number | null {
  const match = env.UTC_OFFSET?.match(/^([+-])(\d\d):?(\d\d)$/)
  if (!match) return null
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 3600 + Number(match[3]) * 60)
}

/**
 * Returns the Dynamic Worker that runs `name`.
 *
 * Dynamic Workers are cached by ID, and the same ID must always get the same code. The ID therefore holds
 * everything that can change: the deploy (version and time) and the sandbox code. While the ID stays the same,
 * the warm isolate is reused and `getApp` is not called.
 */
export function loadSandbox(
  env: Env,
  name: string,
  meta: AppMeta,
  getApp: () => Promise<StoredApp | null>
): WorkerStub {
  // A deleted app starts again at version 1, so the version alone is not unique. The deploy time makes it so
  return env.LOADER.get(`${name}:${meta.version}.${meta.deployedAt}:${codeId(env)}`, async () => {
    const app = await getApp()
    if (!app) throw new Error(`${name} is not deployed`)
    return {
      compatibilityDate: '2026-11-01',
      mainModule: 'sandbox.js',
      modules: {
        ...modulesFor(perl),
        'sandbox.js': sandboxJs,
        'app.json': {
          json: {
            files: app.cgi ? { ...vendorFiles(), ...app.files } : app.files,
            entry: app.entry,
            cgi: app.cgi,
            utcOffset: utcOffset(env),
          },
        },
      },
      // This is other people's Perl: no outbound network, and a limit on CPU time.
      // Apps that write files run inside a Durable Object, where the limit would count the total of all
      // requests in a busy period instead of each request. They rely on the Durable Object's own limit
      globalOutbound: null,
      ...(app.persist ? {} : { limits: { cpuMs: 5000 } }),
    }
  })
}
