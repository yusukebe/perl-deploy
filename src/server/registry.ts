// The list of deployed app names. Durable Objects cannot be listed, so this single object keeps track of them.
import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env'

export class Registry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL)'
    )
  }

  add(name: string) {
    this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO apps (name, created_at) VALUES (?, ?)',
      name,
      Date.now()
    )
  }

  remove(name: string) {
    this.ctx.storage.sql.exec('DELETE FROM apps WHERE name = ?', name)
  }

  names(): string[] {
    return this.ctx.storage.sql
      .exec<{ name: string }>('SELECT name FROM apps ORDER BY name')
      .toArray()
      .map((row) => row.name)
  }
}
