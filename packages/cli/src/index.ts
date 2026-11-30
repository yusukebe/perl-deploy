#!/usr/bin/env node
// The `perl-deploy` command. It collects the files of an app and sends them to the server (packages/server).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { version } from '../package.json'
import type { ModuleDir } from './collect'
import { deployCgi, deployPsgi } from './deploy'
import { list, pickApps, remove, tail } from './manage'
import { loadServer } from './server'
import { NG, banner, dim } from './terminal'

const HELP = `Perl Deploy - deploy Perl apps in seconds

Usage:
  perl-deploy [app.psgi] [options]         Deploy a PSGI app
  perl-deploy --cgi [directory] [options]  Deploy a directory of CGI scripts as it is
  perl-deploy <file.zip> [options]         Deploy a zip of CGI scripts without unzipping it (--cgi is implied)
  perl-deploy list                         List the deployed apps
  perl-deploy delete [name]... [-y]        Delete apps, including the files they wrote (-y skips the prompt)
                                           Without a name, pick the apps from a list
  perl-deploy tail [name]                  Stream requests, Perl errors and warn output

Options:
  -n, --name <name>  App name, which becomes part of the URL (default: the directory name)
  --cgi           CGI mode. Runs the *.cgi files as they are and keeps the files they write
  -o, --open      Open the app in the browser after deploying
                  (at a terminal, you can also press b after the deploy finishes)
  -I <dir>        Bundle a module directory (same as plackup -I; -Ilib also works; repeatable)
  -L <dir>        Bundle modules installed with cpanm -L <dir> (<dir>/lib/perl5). Same as -I <dir>/lib/perl5
                  (lib/ and local/ in the app directory are bundled without asking)
  -a, --all       With list or delete, on a server with several users: include everyone's apps (admins only)
  -h, --help      Show this help
  -v, --version   Show the version

Examples:
  perl-deploy                      Deploy app.psgi in the current directory
  perl-deploy app.psgi --name blog
  perl-deploy --cgi ./bbs          Deploy the CGI scripts in bbs/
  perl-deploy ~/Downloads/bbs.zip  Deploy a downloaded zip as it is
  perl-deploy -Ilib -L local eg/app.psgi     Deploy eg/app.psgi with lib/ and local/ of the current directory

What is sent for a PSGI app:
  The file you name, lib/, templates/, public/ and cpanfile.
  The app is loaded with your local perl, and the CPAN modules it uses are bundled too (XS modules cannot be).
  To preview locally: plackup -Ilib app.psgi

Config file perl-deploy.jsonc (optional, in the app directory):
  {
    "name": "my-app",          // app name
    "include": ["data"],       // extra files and directories to send
    "persist": true,           // keep files written by Perl (PSGI apps; CGI always keeps them)
    "deps": false              // do not bundle CPAN modules automatically
  }

Server:
  Apps are deployed to https://perl-deploy.dev unless you say otherwise. To use your own server, set
  PERL_DEPLOY_URL and PERL_DEPLOY_TOKEN, or write { "url": "...", "token": "..." } to
  ~/.config/perl-deploy/config.json.
`

const USAGE = `  ${dim('Usage:')}
    perl-deploy app.psgi   ${dim('Deploy a PSGI app')}
    perl-deploy --cgi      ${dim('Deploy the CGI scripts in this directory')}
    perl-deploy bbs.zip    ${dim('Deploy a zip of CGI scripts')}
    perl-deploy --help     ${dim('Show all commands and options')}`

type Args = {
  command: string
  paths: string[]
  name?: string
  cgi: boolean
  open: boolean
  all: boolean
  yes: boolean
  moduleDirs: ModuleDir[]
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: 'deploy',
    paths: [],
    cgi: false,
    open: false,
    all: false,
    yes: false,
    moduleDirs: [],
  }
  const commands: Record<string, string> = {
    deploy: 'deploy',
    list: 'list',
    ls: 'list',
    delete: 'delete',
    rm: 'delete',
    tail: 'tail',
  }
  if (argv[0] in commands) args.command = commands[argv.shift()!]
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    // A value may be attached (--name=blog, -Ilib) or be the next argument (--name blog, -I lib)
    const option = arg.match(/^(--name|-n|--local-lib|-I|-L)=?(.*)$/)
    if (option) {
      const value = option[2] || argv[++i]
      if (!value) throw new Error(`${option[1]} requires a value`)
      if (option[1] === '--name' || option[1] === '-n') args.name = value
      // -I is a module directory itself. -L is what was given to cpanm -L; the modules are in its lib/perl5
      else if (option[1] === '-I') args.moduleDirs.push({ dir: value, base: value })
      else args.moduleDirs.push({ dir: value, base: join(value, 'lib', 'perl5'), local: true })
    } else if (arg === '--help' || arg === '-h') args.command = 'help'
    else if (arg === '--version' || arg === '-v') args.command = 'version'
    else if (arg === '--cgi') args.cgi = true
    else if (arg === '--open' || arg === '-o') args.open = true
    else if (arg === '--all' || arg === '-a') args.all = true
    else if (arg === '--yes' || arg === '-y') args.yes = true
    else if (!arg.startsWith('-')) args.paths.push(arg)
    else throw new Error(`Unknown option: ${arg}\n  Run perl-deploy --help for usage`)
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.command === 'help') return (banner(), console.log(HELP))
  if (args.command === 'version') return console.log(version)

  const server = loadServer()
  if (args.command === 'list') return list(server, args.all)
  if (args.command === 'tail') return tail(server, args.paths[0])
  if (args.command === 'delete') {
    if (args.paths.length > 0) return remove(server, args.paths, args.yes)
    // Picked from the list: still ask before deleting
    const names = await pickApps(server, args.all)
    if (!names) return console.log('Cancelled')
    if (names.length === 0) return console.log('Nothing selected')
    return remove(server, names, false)
  }

  const options = { name: args.name, moduleDirs: args.moduleDirs, open: args.open }
  const app = args.paths[0] ?? (args.cgi ? '.' : 'app.psgi')
  // A zip cannot be a PSGI app, so it is CGI even without --cgi
  if (args.cgi || /\.zip$/i.test(app)) return deployCgi(server, app, options)
  if (!existsSync(app)) throw Object.assign(new Error(`${app} was not found`), { hint: USAGE })
  return deployPsgi(server, app, options)
}

main().catch((error: Error & { hint?: string }) => {
  if (process.stdout.isTTY && process.stderr.isTTY) {
    banner()
    console.error(`  ${NG} ${error.message}`)
    if (error.hint) console.error(`\n${error.hint}`)
  } else console.error(`perl-deploy: ${error.message}`)
  process.exitCode = 1
})
