// `perl-deploy app.psgi`, `perl-deploy --cgi dir` and `perl-deploy file.zip`.
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { type Bundle, type Deployed, NAME_PATTERN } from 'perl-deploy-server/protocol'
import {
  type Files,
  type ModuleDir,
  MAX_BYTES,
  NATIVE_PATTERN,
  collectApp,
  collectDependencies,
  collectDirectory,
  collectModules,
  collectZip,
  loadAppConfig,
} from './collect'
import { type Server, call, origin, setOrigin } from './server'
import { ago, ask, color, dim, interactive, openBrowser, readKey, spinner } from './terminal'

export type DeployOptions = { name?: string; moduleDirs: ModuleDir[]; open: boolean }

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)}MB`
const nameFrom = (text: string) => text.toLowerCase().replace(/[^a-z0-9-]+/g, '-')

function checkSize(bytes: number) {
  if (bytes > MAX_BYTES)
    throw new Error(`The app is ${megabytes(bytes)}, over the ${megabytes(MAX_BYTES)} limit`)
}

/** For messages: relative inside the current directory, otherwise absolute with ~ for home. */
function displayPath(path: string): string {
  const absolute = resolve(path)
  const fromHere = relative(process.cwd(), absolute)
  if (!fromHere.startsWith('..')) return fromHere || '.'
  return absolute.startsWith(homedir() + sep) ? '~' + absolute.slice(homedir().length) : absolute
}

const warnNative = (modules: string[]) =>
  modules.length > 0 &&
  console.warn(
    `! XS modules cannot be bundled and will not work once deployed: ${[...new Set(modules)].slice(0, 5).join(', ')}`
  )

/** Adds the directories given with -I / -L. Earlier ones win. Returns the bytes added. */
function addModuleDirs(files: Files, moduleDirs: ModuleDir[]): number {
  let bytes = 0
  for (const moduleDir of moduleDirs) {
    const found = collectModules(moduleDir)
    for (const [path, body] of Object.entries(found.files)) files[path] ??= body
    bytes += found.bytes
    console.log(
      `  Bundled ${displayPath(moduleDir.base)} (${Object.keys(found.files).length} files ${(found.bytes / 1024).toFixed(0)}KB)`
    )
    warnNative(found.native)
  }
  return bytes
}

export async function deployPsgi(server: Server, app: string, options: DeployOptions) {
  const path = resolve(app)
  if (!existsSync(path)) throw new Error(`${app} was not found`)
  const root = dirname(path)
  const entry = basename(path)
  const config = loadAppConfig(root)
  const { files, bytes: appBytes } = collectApp(root, entry, config.include)
  const native = Object.keys(files).filter((file) => NATIVE_PATTERN.test(file))
  if (native.length > 0)
    console.warn(
      `! Found files that look like XS modules. They will not work once deployed: ${native.slice(0, 3).join(', ')}`
    )

  // -I / -L, plus local/ next to the app (where `cpanm -L local` installs) without being asked
  const moduleDirs = [...options.moduleDirs]
  const ownLocal = join(root, 'local', 'lib', 'perl5')
  if (existsSync(ownLocal) && !moduleDirs.some((dir) => resolve(dir.base) === ownLocal)) {
    moduleDirs.push({ dir: join(root, 'local'), base: ownLocal, local: true })
  }
  let bytes = appBytes + addModuleDirs(files, moduleDirs)

  // The CPAN modules that the app loads with the local perl ("deps": false in the app config turns this off)
  if (config.deps !== false) {
    const deps = collectDependencies(
      root,
      entry,
      moduleDirs.map((dir) => resolve(dir.base))
    )
    if ('skipped' in deps)
      console.warn(
        `! Dependencies were not bundled because they could not be detected: ${deps.skipped}`
      )
    else {
      for (const [file, body] of Object.entries(deps.files)) files[file] ??= body
      bytes += deps.bytes
      const tops = [...new Set(deps.modules.map((module) => module.split('::')[0]))]
      if (tops.length > 0)
        console.log(
          `  Bundled dependencies: ${tops.slice(0, 8).join(', ')}${tops.length > 8 ? ', ...' : ''} (${(deps.bytes / 1024).toFixed(0)}KB)`
        )
      warnNative(deps.native)
    }
  }
  checkSize(bytes)

  const name = options.name ?? config.name ?? nameFrom(basename(root))
  await send(
    server,
    name,
    path,
    { entry, files, persist: !!config.persist },
    { label: entry, bytes, open: options.open }
  )
}

/** `app` is a directory of CGI scripts, or a zip of one. */
export async function deployCgi(server: Server, app: string, options: DeployOptions) {
  const path = resolve(app)
  if (!existsSync(path)) throw new Error(`${app} was not found`)
  const zipped = statSync(path).isFile() && /\.zip$/i.test(path)
  if (!zipped && !statSync(path).isDirectory())
    throw new Error(`${app} is neither a directory nor a zip file`)

  const zip = zipped ? collectZip(path) : null
  const { files, bytes } = zip ?? collectDirectory(path)
  if (!Object.keys(files).some((file) => file.endsWith('.cgi')))
    throw new Error(`No .cgi files in ${app}`)
  // The directory name: of the directory itself, of the one inside the zip, or else the zip's file name
  const directory = zip ? (zip.top ?? basename(path).replace(/\.zip$/i, '')) : basename(path)
  const total = bytes + addModuleDirs(files, options.moduleDirs)
  checkSize(total)

  const name =
    options.name ?? (zipped ? undefined : loadAppConfig(path).name) ?? nameFrom(directory)
  const label = zipped ? `${basename(path)} (CGI)` : `${directory}/ (CGI)`
  await send(
    server,
    name,
    path,
    { entry: '', files, cgi: true },
    { label, bytes: total, open: options.open, scripts: cgiScripts(files, directory) }
  )
}

/**
 * The CGI scripts a browser can open, the most likely main one first.
 * Only `.cgi` files that start with `#!` count: old apps also use the extension for settings and data.
 */
function cgiScripts(files: Files, directory: string): string[] {
  const text = (file: string) => Buffer.from(files[file], 'base64').toString('latin1')
  const denied = (file: string) => {
    const dirs = file.split('/').slice(0, -1)
    return dirs.some((_, i) => {
      const htaccess = [...dirs.slice(0, i + 1), '.htaccess'].join('/')
      return htaccess in files && /deny\s+from\s+all/i.test(text(htaccess))
    })
  }
  // The script named after the directory (bbs/bbs.cgi), then index.cgi. Admin and setup-check scripts go last
  const rank = (file: string) => {
    const stem = basename(file, '.cgi')
    if (stem === directory) return 0
    if (stem === 'index') return 1
    return /^(admin|check)/.test(stem) ? 3 : 2
  }
  return Object.keys(files)
    .filter((file) => file.endsWith('.cgi') && text(file).startsWith('#!') && !denied(file))
    .sort(
      (a, b) => rank(a) - rank(b) || a.split('/').length - b.split('/').length || a.localeCompare(b)
    )
}

/**
 * The index.html that is the front page of a CGI app, if there is one. The authors of old CGI apps usually
 * put the page to start from there (a login form, a sample of the counter). An index.html with nothing in it
 * is only there to hide the directory listing and does not count.
 */
function cgiIndex(files: Files): string | null {
  for (const file of ['index.html', 'index.htm']) {
    if (!files[file]) continue
    const html = Buffer.from(files[file], 'base64').toString('latin1')
    if (/(?:href|src|action)\s*=/i.test(html) || html.replace(/<[^>]*>/g, '').trim()) return file
  }
  return null
}

/** The deployed files of a CGI app: top-level files one by one, directories as a count. */
function listing(files: Files, scripts: string[]): string[] {
  const dirs = new Map<string, number>()
  const top: string[] = []
  for (const file of Object.keys(files).sort()) {
    const slash = file.indexOf('/')
    if (slash < 0) top.push(file)
    else dirs.set(file.slice(0, slash), (dirs.get(file.slice(0, slash)) ?? 0) + 1)
  }
  const index = cgiIndex(files)
  const line = (file: string) => {
    if (scripts.includes(file)) return `     ${color('1;32', file)} ${dim('← executable')}`
    if (file === index) return `     ${color('1;36', file)} ${dim('← top page')}`
    return `     ${file}`
  }
  return [
    ...top.map(line),
    ...[...dirs].map(([dir, count]) => dim(`     ${dir}/ (${count} files)`)),
  ]
}

/**
 * If the name is taken by something that was not deployed from this place, ask for another one.
 * An empty answer overwrites. Only asks at a terminal; scripts and CI overwrite as before.
 */
async function chooseName(server: Server, name: string, source: string): Promise<string> {
  if (!interactive()) return name
  for (;;) {
    let overwritable = false
    if (!NAME_PATTERN.test(name)) {
      console.log(
        `  ${color('1;33', '!')} ${color(1, name)} cannot be used ${dim('(a-z, 0-9 and -, starting with a letter, up to 40)')}`
      )
    } else {
      if (origin(server, name) === source) return name
      type Existing = { version: number; deployedAt: number; mine?: boolean }
      const existing = await call<Existing>(server, 'GET', `/__apps/${name}`).catch(() => null)
      if (!existing) return name
      console.log(
        `  ${color('1;33', '!')} ${color(1, name)} is already taken ${dim(`(v${existing.version}, deployed ${ago(existing.deployedAt)})`)}`
      )
      overwritable = existing.mine !== false // a server with several users says when the app is someone else's
    }
    const answer = await ask(
      `  ${color('1;36', '?')} Another name ${dim(overwritable ? '(Enter to overwrite)' : '')}: `
    )
    if (!answer && overwritable) return name
    if (answer) name = answer
  }
}

type Report = { label: string; bytes: number; open: boolean; scripts?: string[] }

async function send(
  server: Server,
  requestedName: string,
  source: string,
  bundle: Bundle,
  { label, bytes, open, scripts = [] }: Report
) {
  const name = await chooseName(server, requestedName, source)
  const started = performance.now()
  const stop = spinner(`Deploying ${name}`)
  const result = await call<Deployed>(
    server,
    'PUT',
    `/__deploy/${encodeURIComponent(name)}`,
    bundle
  ).finally(stop)
  setOrigin(server, name, source)

  const seconds = ((performance.now() - started) / 1000).toFixed(2)
  const count = Object.keys(bundle.files).length
  // A CGI app opens at its index.html if it has a real one, otherwise at its main script
  const url = result.url + (bundle.cgi && !cgiIndex(bundle.files) ? (scripts[0] ?? '') : '')
  console.log('')
  console.log(`  🐪 ${color('1;32', 'Deployed!')}  ${color(1, name)} ${dim(`v${result.version}`)}`)
  console.log(
    `     ${dim(`${label} · ${count} ${count === 1 ? 'file' : 'files'} · ${(bytes / 1024).toFixed(1)}KB · in`)} ${color('1;33', `${seconds}s`)}`
  )
  // With CGI it is not obvious which file to open, so show what was sent
  if (bundle.cgi) console.log(['', ...listing(bundle.files, scripts)].join('\n'))
  console.log('')
  console.log(`  ${color('1;36', '➜')}  ${color('1;4;36', url)}`)
  console.log('')
  if (result.notice) console.log(`  ${dim(result.notice)}\n`)
  if (result.error) {
    console.error(
      `  ${color('1;31', '× Deployed, but the app failed to load:')}\n    ${result.error.split('\n').join('\n    ')}`
    )
    process.exitCode = 1
    return
  }
  if (open) return openBrowser(url)
  if (!interactive()) return
  // Offer to open the app: wait for one key, and leave no trace of the hint
  process.stdout.write(dim('  [b] open in browser  [any other key] exit'))
  const key = await readKey()
  process.stdout.write('\r\x1b[2K')
  // With a Japanese input method left on, "b" arrives as a full-width "ｂ"
  if (/^[bBｂＢ]/.test(key)) openBrowser(url)
}
