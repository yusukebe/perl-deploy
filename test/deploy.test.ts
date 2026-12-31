// End to end: start the server locally, then deploy to it with the built CLI.
// Needs `perl` on the PATH, because the CLI loads the app once to find its dependencies.
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createServer, type ViteDevServer } from 'vite-plus'
import { afterAll, beforeAll, expect, test } from 'vite-plus/test'

let server: ViteDevServer
let url: string

// The server runs inside this process, so the CLI must not block it: no execFileSync
async function cli(...args: string[]): Promise<string> {
  const env = { ...process.env, PERL_DEPLOY_URL: url, PERL_DEPLOY_TOKEN: 'dev-token', CI: '1' }
  const { stdout } = await promisify(execFile)('node', ['packages/cli/dist/cli.mjs', ...args], {
    env,
  })
  return stdout
}
/** Requests an app at its path-style URL. */
const get = (name: string, path: string, init?: RequestInit) =>
  fetch(`${url}/~${name}${path}`, init)

beforeAll(async () => {
  const root = 'packages/server'
  if (!existsSync(`${root}/.dev.vars`))
    copyFileSync(`${root}/.dev.vars.example`, `${root}/.dev.vars`)
  server = await createServer({
    root,
    configFile: `${root}/vite.config.ts`,
    server: { port: 0 },
    logLevel: 'error',
  })
  await server.listen()
  url = server.resolvedUrls!.local[0].replace(/\/$/, '')
})
afterAll(() => server?.close())

test('deploys a PSGI app, lists it and deletes it', async () => {
  expect(await cli('examples/hello/app.psgi', '--name', 'hello')).toContain('Deployed!')

  const response = await get('hello', '/a%20b?x=1', { method: 'POST', body: 'hello!' })
  expect(response.status).toBe(200)
  const text = await response.text()
  expect(text).toContain('Path: /a b')
  expect(text).toContain('Query: x=1')
  expect(text).toContain('Body bytes: 6')

  expect(await cli('list')).toMatch(/hello\s+v1/)
  expect(await cli('delete', 'hello', '--yes')).toContain('Deleted hello')
  expect((await get('hello', '/')).status).toBe(404)
})

test('a PSGI app can round-trip a large binary body', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perl-deploy-test-'))
  writeFileSync(
    join(dir, 'app.psgi'),
    `sub {
  my $input = shift->{'psgi.input'};
  local $/;
  [200, ['Content-Type' => 'application/octet-stream'], [scalar <$input>]];
}`
  )
  await cli(join(dir, 'app.psgi'), '--name', 'echo')
  const body = new Uint8Array(128 * 1024).map((_, i) => i % 256)
  const response = await get('echo', '/', { method: 'POST', body })
  expect(response.status).toBe(200)
  expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true)
  await cli('delete', 'echo', '--yes')
})

test('a CGI app keeps the files it writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perl-deploy-test-'))
  writeFileSync(
    join(dir, 'counter.cgi'),
    `#!/usr/bin/perl
open my $in, '<', 'count.dat'; my $count = <$in> // 0; close $in;
open my $out, '>', 'count.dat' or die $!;
flock $out, 2 or die $!; print $out ++$count; close $out;
chmod 0600, 'count.dat' or die $!;
if ($count == 42) { open my $flag, '>', 'flag' or die $! }
else { unlink '/app/flag' or die $! }
print "Content-Type: text/plain\\n\\n$count";
`
  )
  writeFileSync(join(dir, 'count.dat'), '41')
  // A writable app may include files larger than the engine's default 1 MiB limit.
  writeFileSync(join(dir, 'asset.bin'), Buffer.alloc(1024 * 1024 + 1))
  expect(await cli('--cgi', dir, '--name', 'counter')).toContain('counter.cgi')

  expect(await (await get('counter', '/counter.cgi')).text()).toBe('42')
  expect((await get('counter', '/flag')).status).toBe(200)
  expect(await (await get('counter', '/counter.cgi')).text()).toBe('43')
  expect((await get('counter', '/flag')).status).toBe(404)
  expect(await (await get('counter', '/count.dat')).text()).toBe('43')
  await cli('delete', 'counter', '--yes')
})

test('a Perl error becomes a 500, and the message goes to the log, not to the visitor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perl-deploy-test-'))
  writeFileSync(join(dir, 'app.psgi'), `sub { die "secret detail\\n" }`)
  await cli(join(dir, 'app.psgi'), '--name', 'broken')

  const response = await get('broken', '/')
  expect(response.status).toBe(500)
  expect(await response.text()).toBe('Internal Server Error')

  const logs = await fetch(`${url}/__logs/broken`, {
    headers: { authorization: 'Bearer dev-token' },
  })
  const { entries } = (await logs.json()) as { entries: { error: string | null }[] }
  expect(entries.at(-1)?.error).toBe('secret detail')
  await cli('delete', 'broken', '--yes')
})

test('an app that fails to load is still deployed, and is listed as failing with no hits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perl-deploy-test-'))
  writeFileSync(join(dir, 'app.psgi'), 'sub { syntax error')
  const failed = await cli(join(dir, 'app.psgi'), '--name', 'unloadable').catch((error) => error)
  expect(failed.stderr).toContain('the app failed to load')

  expect(await cli('list')).toMatch(/unloadable\s+v1\s+\S+( ago)?\s+-\s+0\s.*\(failing\)/)
  await cli('delete', 'unloadable', '--yes')
})

test('the API refuses requests without the deploy token', async () => {
  expect((await fetch(`${url}/__apps`)).status).toBe(401)
})
