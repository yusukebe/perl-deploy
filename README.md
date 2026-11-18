# Perl Deploy

Deploy Perl apps to Cloudflare Workers.

```sh
perl-deploy app.psgi
```

```
✔ app.psgi をデプロイしました (v1, 2ファイル 0.4KB, 0.64秒)
  https://perl-deploy.yusukebe.workers.dev/~my-app/
```

Experimental. Work in progress for a lightning talk at YAPC::Tokyo 2026.

## What works

- **PSGI apps**: plain `app.psgi`, Mojolicious, [Pono](https://github.com/yusukebe/pono) (a Hono-like framework built on Router::Boom)
- **CGI scripts**: `perl-deploy --cgi ./bbs` deploys a directory of old-school `*.cgi` files as is. Files the scripts write are kept. `.htaccess` with `deny from all` is honored. `CGI.pm` is provided
- **CPAN modules** (pure Perl only): modules your app loads are collected from your local Perl automatically. `-I lib` and `-L local` (as in `plackup -I` / `cpanm -L`) add more
- **`perl-deploy tail`**: requests, Perl errors and `warn` output
- **Dashboard** at `/dashboard`: apps, files, recent requests, last error

Run `perl-deploy --help` for all options. Preview locally with `plackup -Ilib app.psgi`; Perl Deploy only deploys.

## How it works

```
perl-deploy (bin/deploy.mjs)  ──PUT files──▶  parent Worker (platform/)
                                                   │  stores the files in a Durable Object per app
                                                   ▼
                                    Dynamic Worker per app: Perl (Wasm) + your files mounted at /app
```

- Perl is [goccy/perl-wasm](https://github.com/goccy/perl-wasm) via [`@sandbox-workers/perl`](https://www.npmjs.com/package/@sandbox-workers/perl), patched at build time (`platform/scripts/prepare-runtime.mjs`)
- Apps that do not write files run in parallel and keep a warm Perl interpreter between requests
- Apps that write files (`--cgi`, or `"persist": true`) run inside a Durable Object, one request at a time, with a fresh interpreter per request. Written files are stored in that object's SQLite. No `flock` needed
- CGI scripts are wrapped into a PSGI app by a small adapter in the parent Worker

## Layout

| Path | What |
|---|---|
| `bin/deploy.mjs` | the `perl-deploy` CLI |
| `platform/` | parent Worker, dashboard, runtime patches |
| `platform/vendor/` | Perl modules shipped to CGI apps (CGI.pm 3.65). See its README for origin and license |
| `runtime/` | PSGI bridge (Perl) and HTTP conversion shared by the Worker and tests |
| `bin/perldeploy.mjs`, `runtime/worker-template.mjs` | the first prototype (one Worker per app), kept as `perl-deploy-legacy` |

## Development

```sh
npm test                         # bridge and legacy CLI tests

cd platform
npm install
npm run dev                      # parent Worker on http://localhost:8787 (token: see .dev.vars)
npm run deploy

PERL_DEPLOY_URL=http://localhost:8787 PERL_DEPLOY_TOKEN=dev-token perl-deploy examples/hello/app.psgi
# → http://hello.localhost:8787/
```

The CLI reads the deploy target and token from `~/.config/perl-deploy/config.json` (`{ "url": ..., "token": ... }`), or from `PERL_DEPLOY_URL` / `PERL_DEPLOY_TOKEN`.

## Known limits

- Pure-Perl modules only. No XS
- Apps that write files handle about 6 requests per second
- The first request on a new isolate takes 1–5 seconds
- Request bodies up to 48 KiB
- Deploying requires a token; there is no per-user ownership of app names yet
