// The server: a Cloudflare Worker that receives deploys and runs the deployed apps.
//
//   PUT    /__deploy/:name    deploy an app                  ┐
//   GET    /__apps            list the apps                  │ the API, used by the CLI.
//   GET    /__apps/:name      look up one app                │ Needs the deploy token
//   DELETE /__apps/:name      delete an app                  │
//   GET    /__logs/:name      recent requests of an app      ┘
//
//   ANY    https://<name>.<BASE_DOMAIN>/*    run the app
//   ANY    /~<name>/*                        run the app (when there is no domain for subdomains)
import { Hono } from 'hono'
import {
  type AppInfo,
  BASE_HEADER,
  type Bundle,
  CHECK_HEADER,
  type Deployed,
  ERROR_HEADER,
  NAME_PATTERN,
  OUTPUT_HEADER,
} from '../protocol'
import { type AppMeta, STALE } from './app-store'
import type { Env } from './env'
import { codeId, loadSandbox } from './sandbox'

export { AppStore } from './app-store'
export { Registry } from './registry'
export type { Env }

const MAX_BUNDLE_BYTES = 16 * 1024 * 1024 // of the JSON body, where files are base64
// The entry file name ends up in Perl source, so only plain characters are allowed
const ENTRY_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/

const store = (env: Env, name: string) => env.APPS.getByName(name)
const registry = (env: Env) => env.REGISTRY.getByName('global')

/** Which app is this request for? Null if it is for the API. */
export function resolveApp(
  url: URL,
  baseDomain?: string
): { name: string; url: URL; base: string } | null {
  // name.example.com (and name.localhost during development)
  for (const suffix of [baseDomain && `.${baseDomain}`, '.localhost']) {
    if (!suffix || !url.hostname.endsWith(suffix)) continue
    const name = url.hostname.slice(0, -suffix.length)
    if (NAME_PATTERN.test(name)) return { name, url, base: '' }
  }
  // example.com/~name/
  const match = url.pathname.match(/^\/~([^/]+)(\/.*)?$/)
  if (!match || !NAME_PATTERN.test(match[1])) return null
  const rewritten = new URL(url)
  rewritten.pathname = match[2] ?? '/'
  return { name: match[1], url: rewritten, base: `/~${match[1]}` }
}

/** The public URL of an app, as seen from the URL the API was called with. */
export function appUrl(api: URL, name: string, baseDomain?: string): string {
  if (baseDomain && api.hostname === baseDomain) return `https://${name}.${baseDomain}/`
  if (api.hostname === 'localhost' || api.hostname === '127.0.0.1')
    return `http://${name}.localhost${api.port && `:${api.port}`}/`
  return `${api.origin}/~${name}/`
}

/**
 * Sends a request to the sandbox of an app. Returns null if the app is not deployed.
 * Apps that write files run inside their AppStore, one request at a time. The others run in parallel.
 */
async function callApp(env: Env, name: string, request: Request): Promise<Response | null> {
  const app = store(env, name)
  // See AppStore.start(): an instance that runs old code stops itself, and the second call reaches a new one
  const meta: AppMeta | null = await app.start(codeId(env)).catch((error) => {
    if (!String(error).includes(STALE)) throw error
    return app.start(codeId(env))
  })
  if (!meta) return null
  if (meta.persist) return app.fetch(request)
  return loadSandbox(env, name, meta, () => app.app())
    .getEntrypoint()
    .fetch(request)
}

/** Runs an app for a visitor and logs the request. */
export async function runApp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  name: string,
  url: URL,
  base: string
): Promise<Response> {
  const startedAt = Date.now()
  const forwarded = new Request(url, request)
  forwarded.headers.delete(CHECK_HEADER)
  forwarded.headers.set(BASE_HEADER, base)
  // Cloudflare compresses responses on the way out. If the app (Mojolicious does) compressed them too,
  // the body would arrive compressed twice, so the app is not told that the client accepts it
  forwarded.headers.delete('accept-encoding')

  const response = await callApp(env, name, forwarded)
  if (!response) return new Response(`Not Found: ${name} is not deployed\n`, { status: 404 })

  // The Perl error and what Perl printed go to the log, not to the visitor
  const headers = new Headers(response.headers)
  const error = headers.get(ERROR_HEADER)
  const output = headers.get(OUTPUT_HEADER)
  headers.delete(ERROR_HEADER)
  headers.delete(OUTPUT_HEADER)
  ctx.waitUntil(
    store(env, name).log({
      method: request.method,
      path: url.pathname + url.search,
      status: response.status,
      ms: Date.now() - startedAt,
      error: error && decodeURIComponent(error),
      output: output && decodeURIComponent(output),
    })
  )
  return new Response(response.body, { status: response.status, headers })
}

export const api = new Hono<{ Bindings: Env }>()

api.get('/', (c) =>
  c.text(
    `Perl Deploy\n\n  PERL_DEPLOY_URL=${new URL(c.req.url).origin} PERL_DEPLOY_TOKEN=... npx perl-deploy app.psgi\n`
  )
)

// Everything below needs `Authorization: Bearer <DEPLOY_TOKEN>`
api.use('/__*', async (c, next) => {
  if (!c.env.DEPLOY_TOKEN)
    return c.json(
      { error: 'The server has no DEPLOY_TOKEN. Set one with: wrangler secret put DEPLOY_TOKEN' },
      500
    )
  if (!(await sameText(c.req.header('authorization') ?? '', `Bearer ${c.env.DEPLOY_TOKEN}`)))
    return c.json({ error: 'Invalid deploy token' }, 401)
  return next()
})

/** Compares two strings in constant time, so that response times tell nothing about the token. */
async function sameText(a: string, b: string): Promise<boolean> {
  const digest = (text: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return crypto.subtle.timingSafeEqual(await digest(a), await digest(b))
}

api.put('/__deploy/:name', async (c) => {
  const name = c.req.param('name')
  if (!NAME_PATTERN.test(name)) return c.json({ error: `Invalid app name: ${name}` }, 400)
  const body = await c.req.arrayBuffer()
  if (body.byteLength > MAX_BUNDLE_BYTES) return c.json({ error: 'The app is too large' }, 413)
  let bundle: Bundle
  try {
    bundle = JSON.parse(new TextDecoder().decode(body))
  } catch {
    return c.json({ error: 'The request body is not JSON' }, 400)
  }
  const invalid = validate(bundle)
  if (invalid) return c.json({ error: invalid }, 400)

  const { version } = await store(c.env, name).deploy(bundle)
  await registry(c.env).add(name)
  const deployed: Deployed = {
    name,
    version,
    url: appUrl(new URL(c.req.url), name, c.env.BASE_DOMAIN),
  }

  // Load the app once. This reports compile errors now, and Perl is warm when the first visitor comes.
  // The app stays deployed even if it fails to load
  const check = await callApp(
    c.env,
    name,
    new Request('https://check.invalid/', { headers: { [CHECK_HEADER]: '1' } })
  )
  const error = check?.headers.get(ERROR_HEADER)
  if (error) {
    deployed.error = decodeURIComponent(error)
    const entry = {
      method: 'DEPLOY',
      path: bundle.entry,
      status: 500,
      ms: 0,
      error: deployed.error,
      output: null,
    }
    await store(c.env, name).log(entry, false)
  }
  return c.json(deployed)
})

function validate({ entry, files, cgi }: Bundle): string | null {
  if (!files || typeof files !== 'object') return 'No files'
  for (const [path, body] of Object.entries(files)) {
    if (typeof body !== 'string' || path.startsWith('/') || path.split('/').includes('..'))
      return `This file cannot be deployed: ${path}`
  }
  if (cgi) return Object.keys(files).some((path) => path.endsWith('.cgi')) ? null : 'No .cgi files'
  if (typeof entry !== 'string' || !ENTRY_PATTERN.test(entry) || !(entry in files))
    return 'The entry file is not in files'
  return null
}

api.get('/__apps', async (c) => {
  const names = await registry(c.env).names()
  const summaries = await Promise.all(names.map((name) => store(c.env, name).summary()))
  const apps: AppInfo[] = []
  names.forEach((name, i) => {
    const summary = summaries[i]
    if (!summary) return
    const { version, files, bytes, hits, deployedAt, lastAccessAt, failing } = summary
    apps.push({
      name,
      url: appUrl(new URL(c.req.url), name, c.env.BASE_DOMAIN),
      version,
      files,
      bytes,
      hits,
      deployedAt,
      lastAccessAt,
      failing,
    })
  })
  return c.json({ apps })
})

api.get('/__apps/:name', async (c) => {
  const name = c.req.param('name')
  const meta = NAME_PATTERN.test(name) ? await store(c.env, name).meta() : null
  if (!meta) return c.json({ error: `${name} is not deployed` }, 404)
  return c.json({ name, version: meta.version, deployedAt: meta.deployedAt })
})

api.delete('/__apps/:name', async (c) => {
  const name = c.req.param('name')
  if (!NAME_PATTERN.test(name) || !(await store(c.env, name).meta()))
    return c.json({ error: `${name} is not deployed` }, 404)
  await store(c.env, name).destroy()
  await registry(c.env).remove(name)
  return c.json({ deleted: name })
})

// `perl-deploy tail` polls this once a second, with the ID of the last entry it has seen
api.get('/__logs/:name', async (c) => {
  const name = c.req.param('name')
  if (!NAME_PATTERN.test(name) || !(await store(c.env, name).meta()))
    return c.json({ error: `${name} is not deployed` }, 404)
  const after = c.req.query('after')
  return c.json({
    entries: await store(c.env, name).logs(after === undefined ? undefined : Number(after)),
  })
})

api.notFound((c) => c.text('Not Found\n', 404))

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    const app = resolveApp(new URL(request.url), env.BASE_DOMAIN)
    if (app) return runApp(request, env, ctx, app.name, app.url, app.base)
    return api.fetch(request, env, ctx)
  },
} satisfies ExportedHandler<Env>
