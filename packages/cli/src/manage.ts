// `perl-deploy list`, `perl-deploy delete` and `perl-deploy tail`.
import { basename } from 'node:path'
import type { AppInfo, LogEntry } from 'perl-deploy-server/protocol'
import { loadAppConfig } from './collect'
import { type Server, call, setOrigin } from './server'
import { NG, OK, ago, ask, banner, color, dim } from './terminal'

/** An app as a server with several users may describe it: with the owner, when it is not you. */
type ListedApp = AppInfo & { owner?: string }

/** `all` asks a server with several users for everyone's apps. The server in this repository has one user. */
async function fetchApps(server: Server, all: boolean): Promise<ListedApp[]> {
  const { apps } = await call<{ apps: ListedApp[] }>(server, 'GET', `/__apps${all ? '?all=1' : ''}`)
  return apps.sort((a, b) => b.deployedAt - a.deployedAt)
}

const notes = (app: ListedApp) =>
  (app.owner ? dim(`  (${app.owner})`) : '') + (app.failing ? color(31, '  (failing)') : '')

export async function list(server: Server, all: boolean) {
  const apps = await fetchApps(server, all)
  banner(server.url)
  if (apps.length === 0) return console.log('No apps deployed yet')
  const head = ['NAME', 'VER', 'DEPLOYED', 'LAST HIT', 'HITS', 'URL']
  const rows = apps.map((app) => [
    app.name,
    `v${app.version}`,
    ago(app.deployedAt),
    ago(app.lastAccessAt),
    String(app.hits),
    app.url,
  ])
  const widths = head.map((title, i) => Math.max(title.length, ...rows.map((row) => row[i].length)))
  const line = (cells: string[]) =>
    cells.map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ')
  console.log(dim(line(head)))
  rows.forEach((row, i) => console.log(line(row) + notes(apps[i])))
  console.log(
    dim(`\n${apps.length} ${apps.length === 1 ? 'app' : 'apps'}. Delete with: perl-deploy delete`)
  )
}

/** Deletes apps. What they wrote is gone for good, so this asks first unless `yes` is set. */
export async function remove(server: Server, names: string[], yes: boolean) {
  if (!yes) {
    if (!process.stdin.isTTY)
      throw new Error('Refusing to delete without confirmation. Pass -y to skip the prompt')
    const answer = await ask(
      `Delete ${names.join(', ')}? Files and data cannot be restored. [y/N] `
    )
    if (!/^y(es)?$/i.test(answer)) return console.log('Cancelled')
  }
  for (const name of names) {
    try {
      await call(server, 'DELETE', `/__apps/${encodeURIComponent(name)}`)
      setOrigin(server, name) // forget it, so that a later deploy to this name asks before overwriting
      console.log(`${OK} Deleted ${name}`)
    } catch (error) {
      console.error(`${NG} ${name}: ${(error as Error).message}`)
      process.exitCode = 1
    }
  }
}

/**
 * Lets the user pick apps from a list: ↑↓ to move, space to mark, a for all, Enter to confirm, q to cancel.
 * Returns the picked names, or null when cancelled.
 */
export async function pickApps(server: Server, all: boolean): Promise<string[] | null> {
  const out = process.stdout
  if (!process.stdin.isTTY || !out.isTTY)
    throw new Error('delete requires an app name\n  Run perl-deploy list to see your apps')
  const apps = await fetchApps(server, all)
  banner(server.url)
  if (apps.length === 0) {
    console.log('No apps deployed yet')
    return null
  }
  const cells = apps.map((app) => [
    app.name,
    `v${app.version}`,
    ago(app.deployedAt),
    `${app.hits} hits`,
  ])
  const widths = [0, 1, 2].map((i) => Math.max(...cells.map((row) => row[i].length)))
  const rows = cells.map(
    (row, i) =>
      `${row[0].padEnd(widths[0])}  ${dim(`${row[1].padEnd(widths[1])}  ${row[2].padEnd(widths[2])}  ${row[3]}`)}${notes(apps[i])}`
  )

  const picked = new Set<number>()
  const height = Math.max(3, Math.min(apps.length, (out.rows || 24) - 4)) // scroll when the list is longer than the screen
  let cursor = 0
  let top = 0
  let drawn = 0
  const draw = () => {
    top = Math.max(Math.min(top, cursor), cursor - height + 1)
    const lines = [color(1, 'Select apps to delete')]
    for (let i = top; i < Math.min(apps.length, top + height); i++) {
      lines.push(
        `${i === cursor ? color(36, '>') : ' '} ${picked.has(i) ? color(31, '◉') : dim('◯')} ${rows[i]}`
      )
    }
    const range = apps.length > height ? ` · ${top + 1}-${top + height} of ${apps.length}` : ''
    lines.push(
      dim(`  ${picked.size} selected${range} · space: select · a: all · enter: delete · q: cancel`)
    )
    if (drawn) out.write(`\x1b[${drawn}A`)
    out.write(lines.map((line) => `\r\x1b[2K${line}\n`).join(''))
    drawn = lines.length
  }

  process.stdin.setRawMode(true)
  process.stdin.resume()
  out.write('\x1b[?25l') // hide the cursor while picking
  const chosen = await new Promise<string[] | null>((done) => {
    const onKey = (data: Buffer) => {
      const key = data.toString()
      if (key === '\x1b[A' || key === 'k') cursor = (cursor - 1 + apps.length) % apps.length
      else if (key === '\x1b[B' || key === 'j') cursor = (cursor + 1) % apps.length
      else if (key === ' ') {
        if (!picked.delete(cursor)) picked.add(cursor)
      } else if (key === 'a') {
        if (picked.size === apps.length) picked.clear()
        else apps.forEach((_, i) => picked.add(i))
      } else if (key === '\r' || key === '\n')
        return finish([...picked].sort((a, b) => a - b).map((i) => apps[i].name))
      else if (key === 'q' || key === '\x1b' || key === '\x03') return finish(null)
      draw()
    }
    const finish = (names: string[] | null) => {
      process.stdin.off('data', onKey)
      done(names)
    }
    process.stdin.on('data', onKey)
    draw()
  })
  process.stdin.setRawMode(false)
  process.stdin.pause()
  out.write(`\x1b[${drawn}A\x1b[J\x1b[?25h`) // erase the list and show the cursor again
  return chosen
}

/** Prints the requests to an app, with Perl errors and `warn` output, as they come in. */
export async function tail(server: Server, requestedName?: string) {
  const name =
    requestedName ??
    loadAppConfig(process.cwd()).name ??
    basename(process.cwd())
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
  const fetchLogs = async (after?: number) => {
    const { entries } = await call<{ entries: LogEntry[] }>(
      server,
      'GET',
      `/__logs/${encodeURIComponent(name)}${after === undefined ? '' : `?after=${after}`}`
    )
    return entries
  }
  const indent = (text: string) =>
    text
      .split('\n')
      .map((line) => '    ' + line)
      .join('\n')

  let entries = await fetchLogs()
  console.log(dim(`Tailing logs of ${name} (Ctrl+C to quit)`))
  let last = 0
  for (;;) {
    for (const entry of entries) {
      const time = new Date(entry.at).toLocaleTimeString('en-GB')
      const status = color(entry.status >= 500 ? 31 : entry.status >= 400 ? 33 : 32, entry.status)
      console.log(`${dim(time)} ${entry.method} ${entry.path} ${status} ${dim(entry.ms + 'ms')}`)
      if (entry.error) console.log(color(31, indent(entry.error)))
      if (entry.output) console.log(dim(indent(entry.output)))
      last = entry.id
    }
    await new Promise((done) => setTimeout(done, 1000))
    // A network error here is temporary: try again next round
    entries = await fetchLogs(last).catch(() => [])
  }
}
