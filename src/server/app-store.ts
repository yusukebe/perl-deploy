// Everything the server keeps about one app: its files, its version and its recent requests.
// A Durable Object with SQLite storage. There is one per app, addressed by the app name.
import { DurableObject } from 'cloudflare:workers'
import type { Bundle, LogEntry } from '../protocol'
import type { Env } from './env'
import { codeId, loadSandbox } from './sandbox'

export type AppMeta = {
  version: number
  deployedAt: number
  entry: string
  cgi: boolean
  persist: boolean
}
export type StoredApp = AppMeta & { files: Bundle['files'] }
export type AppSummary = AppMeta & {
  files: number
  bytes: number
  hits: number
  lastAccessAt: number | null
  failing: boolean
}

const MAX_LOGS = 500
const FACET = 'app'
/** The error that start() aborts with. The caller tries again and reaches a fresh instance. */
export const STALE = 'perl-deploy: stale code'

export class AppStore extends DurableObject<Env> {
  /** The code ID that the running facet was started with. */
  private running?: string

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // `body` is base64, so binary files (images) can be stored as text
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, body TEXT NOT NULL)'
    )
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, method TEXT, path TEXT, status INTEGER, ms INTEGER, error TEXT, output TEXT)'
    )
  }

  /** Replaces the app's files. Files that Perl wrote survive a deploy. */
  deploy({ entry, files, cgi = false, persist = false }: Bundle): AppMeta {
    const { kv, sql } = this.ctx.storage
    const meta: AppMeta = {
      version: (this.meta()?.version ?? 0) + 1,
      deployedAt: Date.now(),
      entry,
      cgi,
      persist: persist || cgi, // CGI scripts write files as a matter of course
    }
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM files')
      for (const [path, body] of Object.entries(files))
        sql.exec('INSERT INTO files (path, body) VALUES (?, ?)', path, body)
      kv.put('meta', meta)
    })
    return meta
  }

  meta(): AppMeta | null {
    return this.ctx.storage.kv.get<AppMeta>('meta') ?? null
  }

  app(): StoredApp | null {
    const meta = this.meta()
    if (!meta) return null
    const files: Bundle['files'] = {}
    for (const { path, body } of this.ctx.storage.sql.exec<{ path: string; body: string }>(
      'SELECT path, body FROM files'
    ))
      files[path] = body
    return { ...meta, files }
  }

  /**
   * Called before every run of the app. Returns the app's meta, or null if it is not deployed.
   *
   * A Durable Object that never goes idle can keep running the old code after the server is deployed.
   * `expected` is the code ID of the caller. If this object has another one, it stops itself, and the
   * caller's next call starts a new instance with the new code.
   */
  start(expected: string): AppMeta | null {
    if (expected !== codeId(this.env)) this.ctx.abort(STALE)
    return this.meta()
  }

  /**
   * Runs an app that writes files. The sandbox runs as a child of this object (a facet),
   * and what Perl writes is stored in the child's own SQLite.
   */
  async fetch(request: Request): Promise<Response> {
    const meta = this.meta()
    if (!meta) return new Response('Not Found\n', { status: 404 })
    // A facet keeps the code it was started with. Stop it when the app or the sandbox has changed
    const code = `${meta.version}.${meta.deployedAt}:${codeId(this.env)}`
    if (this.running !== code) {
      this.ctx.facets.abort(FACET, new Error('code updated'))
      this.running = code
    }
    const name = this.ctx.id.name!
    const facet = this.ctx.facets.get(FACET, () => ({
      class: loadSandbox(this.env, name, meta, async () => this.app()).getDurableObjectClass('App'),
    }))
    return facet.fetch(request)
  }

  /**
   * Records one request. `perl-deploy tail` reads these.
   * `visit` is false for the entry that a failed deploy leaves: it is not a visitor's request.
   */
  log(entry: Omit<LogEntry, 'id' | 'at'>, visit = true) {
    const { kv, sql } = this.ctx.storage
    const { method, path, status, ms, error, output } = entry
    sql.exec(
      'INSERT INTO logs (at, method, path, status, ms, error, output) VALUES (?, ?, ?, ?, ?, ?, ?)',
      Date.now(),
      method,
      path,
      status,
      ms,
      error,
      output
    )
    sql.exec('DELETE FROM logs WHERE id <= (SELECT MAX(id) FROM logs) - ?', MAX_LOGS)
    if (!visit) return
    kv.put('stats', {
      hits: (kv.get<{ hits: number }>('stats')?.hits ?? 0) + 1,
      lastAccessAt: Date.now(),
    })
  }

  /** Log entries, oldest first: those after the ID `after`, or the latest ones. */
  logs(after?: number): LogEntry[] {
    const sql = this.ctx.storage.sql
    if (after !== undefined)
      return sql
        .exec<LogEntry>('SELECT * FROM logs WHERE id > ? ORDER BY id LIMIT 100', after)
        .toArray()
    return sql.exec<LogEntry>('SELECT * FROM logs ORDER BY id DESC LIMIT 100').toArray().reverse()
  }

  summary(): AppSummary | null {
    const meta = this.meta()
    if (!meta) return null
    const { kv, sql } = this.ctx.storage
    const stats = kv.get<{ hits: number; lastAccessAt: number }>('stats')
    // `length(body) * 3 / 4` is the size of the base64 decoded, give or take two bytes per file
    const { files, bytes } = sql
      .exec<{ files: number; bytes: number }>(
        'SELECT COUNT(*) AS files, COALESCE(SUM(length(body) * 3 / 4), 0) AS bytes FROM files'
      )
      .one()
    const errors = sql
      .exec('SELECT 1 FROM logs WHERE error IS NOT NULL AND at >= ? LIMIT 1', meta.deployedAt)
      .toArray()
    return {
      ...meta,
      files,
      bytes,
      hits: stats?.hits ?? 0,
      lastAccessAt: stats?.lastAccessAt ?? null,
      failing: errors.length > 0,
    }
  }

  /** Deletes the app, its logs and everything Perl wrote. */
  destroy() {
    const { kv, sql } = this.ctx.storage
    this.ctx.facets.delete(FACET)
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM files')
      sql.exec('DELETE FROM logs')
      kv.delete('meta')
      kv.delete('stats')
    })
  }
}
