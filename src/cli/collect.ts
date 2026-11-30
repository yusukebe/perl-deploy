// Collects the files to deploy. Everything here returns files as path → base64, ready to be sent.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'

export type Files = Record<string, string>
export type Collected = { files: Files; bytes: number }

/** Optional settings next to the app. Comments and trailing commas are allowed. */
export const APP_CONFIG = 'perl-deploy.jsonc'
export type AppConfig = { name?: string; include?: string[]; persist?: boolean; deps?: boolean }

export const MAX_BYTES = 8 * 1024 * 1024
// Perl on Wasm cannot load C extensions (XS). Compiled extensions and their sources are worth a warning
export const NATIVE_PATTERN = /\.(xs|so|bundle|dll|dylib)$/
// Sent along with a PSGI app when they exist. templates/ and public/ are where Mojolicious keeps things
const DEFAULT_INCLUDE = ['lib', 'cpanfile', 'templates', 'public']
const SKIP = new Set(['node_modules', 'local', 't', 'xt'])

export function loadAppConfig(root: string): AppConfig {
  const path = join(root, APP_CONFIG)
  if (!existsSync(path)) return {}
  const text = readFileSync(path, 'utf8')
    .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? '')
    .replace(/,(\s*[}\]])/g, '$1')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`Cannot read ${APP_CONFIG}: ${(error as Error).message}`)
  }
}

/** Adds every file under `dir` to `into`, under the path prefix `prefix`. Returns the bytes added. */
function addTree(
  into: Files,
  dir: string,
  prefix: string,
  skip: (name: string, top: boolean) => boolean = () => false,
  top = true
): number {
  let bytes = 0
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (skip(item.name, top)) continue
    const path = join(dir, item.name)
    const name = prefix + item.name
    if (item.isDirectory()) bytes += addTree(into, path, `${name}/`, skip, false)
    else if (item.isFile() && !(name in into)) {
      const data = readFileSync(path)
      into[name] = data.toString('base64')
      bytes += data.byteLength
    }
  }
  return bytes
}

/** A PSGI app: the entry file, the usual directories next to it, and what `include` in the app config adds. */
export function collectApp(root: string, entry: string, include: string[] = []): Collected {
  const files: Files = {}
  let bytes = 0
  for (const target of new Set([entry, ...DEFAULT_INCLUDE, ...include])) {
    const path = resolve(root, target)
    const name = relative(root, path).split(sep).join('/')
    if (name.startsWith('..'))
      throw new Error(`Cannot include a path outside the app directory: ${target}`)
    if (!existsSync(path)) {
      if (include.includes(target))
        throw new Error(`${target}, listed in "include" of ${APP_CONFIG}, was not found`)
      continue
    }
    if (statSync(path).isDirectory())
      bytes += addTree(files, path, `${name}/`, (item) => item.startsWith('.') || SKIP.has(item))
    else {
      const data = readFileSync(path)
      files[name] = data.toString('base64')
      bytes += data.byteLength
    }
  }
  return { files, bytes }
}

/** A CGI app: the whole directory, including files like .htaccess. */
export function collectDirectory(root: string): Collected {
  const files: Files = {}
  const bytes = addTree(files, root, '', (item) =>
    ['.git', '.DS_Store', 'node_modules', APP_CONFIG].includes(item)
  )
  return { files, bytes }
}

/**
 * A CGI app in a zip file, read without unpacking it, so that a downloaded archive can be deployed as it is.
 * If everything in the zip is inside one directory, that directory becomes the root and its name is returned as `top`.
 */
export function collectZip(zipPath: string): Collected & { top: string | null } {
  const zip = readFileSync(zipPath)
  // The "end of central directory" record near the end says where the list of files is
  let end = zip.length - 22
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0) throw new Error(`${zipPath} is not a zip file`)
  const count = zip.readUInt16LE(end + 10)
  let offset = zip.readUInt32LE(end + 16)

  const entries: { path: string; method: number; packed: number; size: number; local: number }[] =
    []
  let bytes = 0
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error(`${zipPath} is corrupted`)
    const encrypted = zip.readUInt16LE(offset + 8) & 1
    const method = zip.readUInt16LE(offset + 10)
    const packed = zip.readUInt32LE(offset + 20)
    const size = zip.readUInt32LE(offset + 24)
    const nameLength = zip.readUInt16LE(offset + 28)
    const extraLength = zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
    const local = zip.readUInt32LE(offset + 42)
    const path = zip.toString('utf8', offset + 46, offset + 46 + nameLength).replaceAll('\\', '/')
    offset += 46 + nameLength + extraLength

    const parts = path.split('/')
    if (path.endsWith('/')) continue // a directory
    if (parts.includes('..') || path.startsWith('/'))
      throw new Error(`${zipPath} contains an unsafe path: ${path}`)
    if (parts.some((part) => ['__MACOSX', '.DS_Store', '.git'].includes(part))) continue
    if (encrypted) throw new Error(`${zipPath} is encrypted`)
    if (method !== 0 && method !== 8)
      throw new Error(`Unsupported compression method in ${zipPath}: ${path}`)
    // Check the size before unpacking anything
    bytes += size
    if (bytes > MAX_BYTES)
      throw new Error(`The unzipped files are over the ${MAX_BYTES / 1024 / 1024}MB limit`)
    entries.push({ path, method, packed, size, local })
  }

  const tops = new Set(entries.map((entry) => entry.path.split('/')[0]))
  const top =
    tops.size === 1 && entries.every((entry) => entry.path.includes('/')) ? [...tops][0] : null

  const files: Files = {}
  for (const entry of entries) {
    const start =
      entry.local + 30 + zip.readUInt16LE(entry.local + 26) + zip.readUInt16LE(entry.local + 28)
    const raw = zip.subarray(start, start + entry.packed)
    const data =
      entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: entry.size || 1 })
    files[top ? entry.path.slice(top.length + 1) : entry.path] = data.toString('base64')
  }
  return { files, bytes, top }
}

/** A module directory given with -I, or with -L (then `base` is its lib/perl5). */
export type ModuleDir = { dir: string; base: string; local?: boolean }

/**
 * A whole module directory. On the server it lands in /app/local/lib/perl5, which is in @INC.
 * Architecture-specific directories hold C extensions and are left out; `native` names what was found there.
 */
export function collectModules({ dir, base, local }: ModuleDir): Collected & { native: string[] } {
  const root = resolve(base)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(
      local
        ? `${dir}/lib/perl5 does not exist. -L takes the directory you gave to cpanm -L (to add a module directory itself, use -I ${dir})`
        : `No such directory: ${dir}`
    )
  }
  const archname =
    spawnSync('perl', ['-MConfig', '-e', 'print $Config{archname}'], { encoding: 'utf8' }).stdout ||
    ''
  const isArchDir = (name: string) =>
    name === archname ||
    /^(darwin|linux|x86_64|aarch64|arm64|i[3-6]86|MSWin32|amd64)[-\w.]*$/.test(name)
  const native: string[] = []
  const findNative = (path: string) => {
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (item.isDirectory()) findNative(join(path, item.name))
      else if (/\.(bundle|so|dll|dylib)$/.test(item.name))
        native.push(item.name.replace(/\.[^.]+$/, ''))
    }
  }
  const files: Files = {}
  const bytes = addTree(files, root, 'local/lib/perl5/', (name, top) => {
    if (top && isArchDir(name) && statSync(join(root, name)).isDirectory()) {
      findNative(join(root, name))
      return true
    }
    return name.startsWith('.') || NATIVE_PATTERN.test(name)
  })
  return { files, bytes, native }
}

// Loads the app with the local perl and prints what ended up in %INC, plus where the core modules live
const TRACE_SCRIPT = `
use Config;
$ENV{PLACK_ENV} ||= 'deployment';
my $app = do "./$ARGV[0]";
if ($@ || !defined $app) { print STDERR $@ || $!; exit 2 }
print "core\\t$_\\n" for grep { defined && length } @Config{qw(privlibexp archlibexp)};
print "arch\\t$_\\n" for grep { defined && length } @Config{qw(sitearchexp vendorarchexp)};
print "inc\\t$_\\t$INC{$_}\\n" for sort keys %INC;
`

export type Dependencies = Collected & { modules: string[]; native: string[] }

/**
 * The CPAN modules the app uses, taken from the local Perl. If `plackup` runs the app here, the same modules
 * are deployed with it.
 *
 * For every loaded module, its whole top-level namespace is sent (Mojolicious::Lite brings Mojolicious.pm and
 * all of Mojolicious/), so that plugins loaded later and non-.pm files like templates are not missed.
 * `moduleDirs` are directories that are deployed as a whole anyway.
 */
export function collectDependencies(
  root: string,
  entry: string,
  moduleDirs: string[]
): Dependencies | { skipped: string } {
  const include = ['-Ilib', ...moduleDirs.map((dir) => `-I${dir}`)]
  const result = spawnSync('perl', [...include, '-e', TRACE_SCRIPT, entry], {
    cwd: root,
    encoding: 'utf8',
  })
  if (result.error) return { skipped: 'the perl command was not found' }
  if (result.status !== 0)
    return {
      skipped: `local perl could not load ${entry}:\n    ${result.stderr.trim().split('\n')[0]}`,
    }

  const core: string[] = []
  const arch: string[] = []
  const loaded: [name: string, path: string][] = []
  for (const line of result.stdout.split('\n')) {
    const [kind, a, b] = line.split('\t')
    if (kind === 'core') core.push(a)
    else if (kind === 'arch') arch.push(a)
    else if (kind === 'inc' && b) loaded.push([a, b])
  }
  const under = (path: string, dirs: string[]) =>
    dirs.some((dir) => path === dir || path.startsWith(dir + sep))

  const files: Files = {}
  const modules: string[] = []
  const native: string[] = []
  let bytes = 0
  const add = (path: string, name: string) => {
    if (`local/lib/perl5/${name}` in files) return
    const data = readFileSync(path)
    files[`local/lib/perl5/${name}`] = data.toString('base64')
    bytes += data.byteLength
  }
  for (const [name, path] of loaded) {
    if (!isAbsolute(path) || !name.endsWith('.pm')) continue
    // Not the app's own files, not core modules, not what -I / -L already deploys
    if (under(path, [root]) || under(path, core) || under(path, moduleDirs)) continue
    const module = name.slice(0, -3).replaceAll('/', '::')
    if (under(path, arch)) {
      native.push(module) // lives in an architecture-specific directory: most likely XS
      continue
    }
    modules.push(module)
    add(path, name)
    const top = name.split('/')[0].replace(/\.pm$/, '')
    const incDir = path.slice(0, -name.length)
    if (existsSync(join(incDir, `${top}.pm`))) add(join(incDir, `${top}.pm`), `${top}.pm`)
    const tree = join(incDir, top)
    if (existsSync(tree) && statSync(tree).isDirectory())
      bytes += addTree(files, tree, `local/lib/perl5/${top}/`)
  }
  return { files, bytes, modules, native }
}
