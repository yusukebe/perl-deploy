# Perl Deploy

Deploy Perl apps in seconds.

```
npx perl-deploy app.psgi
```

```
  🐪 Deployed!  hello v1
     app.psgi · 1 file · 0.2KB · in 1.84s

  ➜  https://hello.perl-deploy.dev/
```

PSGI apps, web frameworks like Mojolicious, and the CGI scripts you wrote in 2001. One command, one URL, nothing to set up.

Perl runs as WebAssembly on Cloudflare Workers. This repository has both halves: the `perl-deploy` command (`packages/cli`), and the server it deploys to (`packages/server`), which you can [run on your own Cloudflare account](#run-your-own-server).

## Deploying

### PSGI

Any file that returns a PSGI application.

```perl
# app.psgi
my $app = sub {
    my $env = shift;
    return [ 200, [ 'Content-Type' => 'text/plain' ], [ "Hello, Perl!\n" ] ];
};
```

```
npx perl-deploy app.psgi
```

`lib/`, `templates/`, `public/` and `cpanfile` next to the file are sent with it. The app is loaded once with your local `perl`, and the CPAN modules it uses are bundled automatically, so a Mojolicious app deploys the same way:

```perl
use Mojolicious::Lite -signatures;

get '/' => sub ($c) {
    $c->render(text => 'Hello Mojolicious!');
};

app->start;
```

Preview locally with `plackup app.psgi`, as you always have.

### CGI

Point it at a directory of CGI scripts, or at the zip you downloaded.

```
npx perl-deploy --cgi ./bbs
npx perl-deploy bbs.zip
```

`*.cgi` files run as they are. Files they write (logs, counters, posts) are kept. `.htaccess` files with `deny from all` are respected. `CGI.pm` is provided.

### Commands

```
perl-deploy [app.psgi]          Deploy a PSGI app
perl-deploy --cgi [directory]   Deploy a directory of CGI scripts
perl-deploy <file.zip>          Deploy a zip of CGI scripts
perl-deploy list                List the deployed apps
perl-deploy delete [name]...    Delete apps. Without a name, pick them from a list
perl-deploy tail [name]         Stream requests, errors and warn output
```

| Option              |                                                                       |
| ------------------- | --------------------------------------------------------------------- |
| `-n, --name <name>` | App name, which becomes the subdomain. Defaults to the directory name |
| `-I <dir>`          | Bundle a module directory, like `plackup -I`                          |
| `-L <dir>`          | Bundle modules installed with `cpanm -L <dir>`                        |
| `-o, --open`        | Open the app in the browser after deploying                           |

Run `perl-deploy --help` for everything.

### Which server

The command deploys to https://perl-deploy.dev, the author's server, unless you tell it otherwise:

```
export PERL_DEPLOY_URL=https://perl-deploy.example.workers.dev
export PERL_DEPLOY_TOKEN=your-token
```

or the same in `~/.config/perl-deploy/config.json` as `{ "url": "...", "token": "..." }`.

## Run your own server

You need a Cloudflare account on the Workers Paid plan (Dynamic Workers are not available on the free plan), Node.js and pnpm.

```
git clone https://github.com/yusukebe/perl-deploy
cd perl-deploy
pnpm install
pnpm run deploy
pnpm --filter perl-deploy-server exec wrangler secret put DEPLOY_TOKEN   # any long random string
```

The deploy prints the URL of your server, like `https://perl-deploy.example.workers.dev`. Give it to the CLI together with the token (see [Which server](#which-server)), and deploy:

```
npx perl-deploy app.psgi
#  ➜  https://perl-deploy.example.workers.dev/~hello/
```

### Custom domain

With a domain of your own on Cloudflare, each app gets a subdomain: `https://hello.example.com/`. In `packages/server/wrangler.jsonc`, set `BASE_DOMAIN` and the two routes that are commented out there, add a proxied DNS record for `*.example.com`, and deploy again.

### Settings

All in `packages/server/wrangler.jsonc`, except the token.

| Name           |                                                                  |
| -------------- | ---------------------------------------------------------------- |
| `DEPLOY_TOKEN` | Secret. Whoever has it can deploy, list and delete apps          |
| `BASE_DOMAIN`  | Serve apps at `<name>.<BASE_DOMAIN>`. Without it, at `/~<name>/` |
| `UTC_OFFSET`   | Time zone of Perl's `localtime`, like `+09:00`. Without it, UTC  |

## How it works

```
perl-deploy  ──PUT files──▶  server (a Worker)
   CLI                         │  keeps the files in a Durable Object per app
                               ▼
                             sandbox (a Dynamic Worker per app)
                               Perl (Wasm) with the files mounted at /app
```

- **Perl** is [goccy/perl-wasm](https://github.com/goccy/perl-wasm), as packaged by [`@sandbox-workers/perl`](https://github.com/syumai/sandbox-workers). That package is made for running short snippets, so a few limits are patched at build time (`packages/server/build/perl-runtime.ts`).
- **A request** is turned into a PSGI environment in JavaScript and passed to Perl, and the PSGI response comes back the same way (`packages/server/src/sandbox/`).
- **Apps that only read their files** run in parallel and keep Perl warm, so the app and its framework are loaded once.
- **Apps that write files** (all CGI apps, or `"persist": true`) run inside a Durable Object, one request at a time, each with a fresh Perl. What they write is stored in that object's SQLite. No `flock` needed.
- **CGI scripts** are wrapped into a PSGI app by a small adapter (`cgi.pl`).

[Design notes](docs/design.md) explains the reasons: why Dynamic Workers, why the runtime is patched, why there are two ways to run an app.

### Layout

```
packages/
  cli/                the perl-deploy command, published to npm
  server/             the Worker you deploy to Cloudflare
    src/              the deploy API, and routing requests to apps
    src/sandbox/      what runs next to Perl inside each app's Dynamic Worker (TypeScript and Perl)
    src/protocol.ts   the types and names the CLI, the server and the sandbox share
    build/            the build-time patch for the Perl runtime
    vendor/           Perl modules given to CGI apps (CGI.pm)
    test/             unit tests of the server
test/                 end to end: starts the server and deploys to it with the CLI
```

## Development

Built with [Vite+](https://viteplus.dev).

```
cp packages/server/.dev.vars.example packages/server/.dev.vars   # DEPLOY_TOKEN=dev-token
pnpm dev      # the server on http://localhost:5173
pnpm test     # deploys real apps to a local server; needs perl
pnpm check    # format, lint and types
```

```
PERL_DEPLOY_URL=http://localhost:5173 PERL_DEPLOY_TOKEN=dev-token node packages/cli/dist/cli.mjs examples/hello/app.psgi
#  ➜  http://hello.localhost:5173/
```

`pnpm dev` builds the sandbox first (`vp pack`). Restart it after changing `packages/server/src/sandbox/`.

### Releasing the CLI

Set the version in `packages/cli/package.json`, merge, and push a tag with the same number:

```
git tag v0.2.0 && git push origin v0.2.0
```

The `release` workflow stages the package on npm. It is published once a maintainer approves it on npmjs.com.

## Limits

- Pure-Perl modules only. XS modules cannot be bundled.
- Apps cannot make outbound network requests.
- Streaming and delayed PSGI responses are not supported.
- Request bodies up to 1 MB, responses up to about 3 MB, an app up to 8 MB.
- Apps that write files handle a few requests per second.

## License

MIT. Perl and the modules in `vendor/` come with their own licenses; see `packages/server/vendor/README.md` and the notices in `@sandbox-workers/perl`.
