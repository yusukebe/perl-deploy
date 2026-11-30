# Design notes

Why Perl Deploy is built the way it is. The numbers are measurements on Cloudflare from November 2026.

## The goal

`perl-deploy app.psgi` should give you a URL in about a second, with nothing to install and no account to create. That rules out building or uploading a whole runtime per deploy: a deploy has to be "send a few files".

So the server keeps one copy of Perl, and a deploy only adds the app's files.

## Why Dynamic Workers

The first prototype did what you would expect on Cloudflare: every app became its own Worker, deployed to the user's own account. It worked, but each deploy uploaded 14.5 MB (Perl and its standard library), needed a 257 MB `npm install`, and needed a Cloudflare login.

With [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/), one Worker (the server) starts other Workers at runtime from code and data it already holds. That gives:

- **Small, fast deploys.** What gets deployed is the app, not the runtime: 0.4 KB for a hello world instead of 14.5 MB. The server stores the files in a Durable Object. Nothing is built or uploaded to Cloudflare.
- **No account for the person deploying.** They talk to the server, not to Cloudflare.
- **A subdomain and a private file store per app**, handed out by the server.

### Why not run every app inside the one Worker?

It is not for isolation. Perl runs as WebAssembly, and the Wasm sandbox already keeps one app's Perl away from another's memory and files.

It is for memory. A started Perl interpreter with an app loaded is big, and an isolate has 128 MB. In our tests one isolate could hold two or three started interpreters; the fourth made it exceed its memory. A single Worker serving many apps would therefore keep throwing interpreters away and starting them again, and starting Perl with a framework takes a second or more.

A Dynamic Worker per app gives each app its own isolate, so its interpreter can stay. Measured on the same Mojolicious app: when the interpreter was warm, both designs answered in 0.06 to 0.10 s. But with everything in one Worker the median was 1.24 s, because most requests found no warm interpreter; with a Dynamic Worker per app it was 0.10 s.

In short: **the Wasm sandbox isolates, and the Dynamic Worker is where an app's warm Perl lives.**

## Why the Perl runtime is patched

Perl comes from [goccy/perl-wasm](https://github.com/goccy/perl-wasm), packaged for Workers by [`@sandbox-workers/perl`](https://github.com/syumai/sandbox-workers). That package is designed for running short snippets of code through a Service Binding: code up to 64 KiB, results up to 64 KiB, a new interpreter for every call.

A web app needs a different shape: megabytes of framework code, HTML responses, and an interpreter that stays. Perl Deploy uses the same Wasm module and the same JavaScript glue, and changes a few things while bundling them (`packages/server/build/perl-runtime.ts`):

- the app's files are mounted at `/app`
- limits on output are raised
- `flock`, `chmod` and similar calls succeed instead of crashing, because old CGI scripts call them
- a `bootPerl()` function starts an interpreter and keeps it for later calls

The patches are string replacements against one pinned version, which is fragile. If upstream grows options for these things, the patches should go.

## Why there are two ways to run an app

**Apps that only read their files** run as plain Dynamic Workers. Requests are handled in parallel, across as many isolates as Cloudflare starts, and each isolate keeps its Perl warm.

**Apps that write files** (every CGI app, and PSGI apps with `"persist": true`) cannot work like that: two isolates would each have their own copy of the files. They run inside a Durable Object instead, as a facet of the object that stores the app. That gives them:

- one place where the files live (the object's SQLite)
- one request at a time, so reading, running Perl and writing back never interleave. This is what `flock` was for, and why it can be a no-op
- a fresh interpreter per request, which is what a CGI script expects: it was written to be a process that starts, prints and exits

The cost is throughput. Such an app handles a few requests per second. For a guest book from 2001 that is plenty.

## Why the CLI bundles CPAN modules

There is no `cpanm` on the server and no build step. Instead the CLI loads the app once with the local `perl`, looks at `%INC` to see which modules it pulled in, and sends those along. If `plackup app.psgi` works on your machine, the same modules are deployed.

This only works for pure-Perl modules. XS modules are compiled for your machine, not for Wasm, so the CLI warns and leaves them out.

## Why requests travel as JSON and hex

The runtime can pass one string into Perl and get one string back. So the sandbox turns the request into a PSGI environment in JavaScript, passes it as JSON inside a piece of Perl source, and reads the response back as a line of JSON followed by the body.

Bodies are hex-encoded because Perl can decode and encode hex natively (`pack 'H*'`), while base64 would need either an XS module or a slow loop written in Perl.

## Why the server stores apps in Durable Objects

One Durable Object per app holds its files, its version and its recent requests. It is addressed by the app name, so there is no database to set up and nothing shared between apps. A separate, single object keeps the list of names, because Durable Objects cannot be listed.

## What follows from all this

The limits in the README are consequences of the above, not policy:

- no XS modules, because Perl is Wasm
- no outbound network from apps, because the server runs other people's code and switches it off
- no streaming responses, because a response is one string coming back from Perl
- request bodies up to 1 MB and responses up to about 3 MB, because they pass through the interpreter's 64 MiB of memory several times
