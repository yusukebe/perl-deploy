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

https://perl-deploy.dev

## PSGI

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

## CGI

Point it at a directory of CGI scripts, or at the zip you downloaded.

```
npx perl-deploy --cgi ./bbs
npx perl-deploy bbs.zip
```

`*.cgi` files run as they are. Files they write (logs, counters, posts) are kept. `.htaccess` files with `deny from all` are respected.

## Commands

```
perl-deploy [app.psgi]          Deploy a PSGI app
perl-deploy --cgi [directory]   Deploy a directory of CGI scripts
perl-deploy <file.zip>          Deploy a zip of CGI scripts
perl-deploy list                List your apps
perl-deploy delete [name]...    Delete apps. Without a name, pick them from a list
perl-deploy tail [name]         Stream requests, errors and warn output
```

| Option | |
|---|---|
| `-a, --all` | With `list` or `delete`: include everyone's apps. Admins only (needs a deploy token) |
| `-n, --name <name>` | App name, which becomes the subdomain. Defaults to the directory name |
| `-I <dir>` | Bundle a module directory, like `plackup -I` |
| `-L <dir>` | Bundle modules installed with `cpanm -L <dir>` |
| `-o, --open` | Open the app in the browser after deploying |

After a deploy, press `b` to open the app in the browser.

## Guest access

No sign-up and no token. You can deploy up to 3 apps, and only the machine that deployed an app can update or delete it.

This is a limited-time experiment. Guest deploys are open until December 6, 2026 (JST), and all guest apps are deleted after that.

An app may also be removed earlier without notice. Once a name is free again, anyone can deploy a different app under it, so do not expect a URL to keep showing the same app.

## Limits

- Pure-Perl modules only. XS modules cannot be bundled.
- Apps cannot make outbound network requests.
- Streaming and delayed PSGI responses are not supported.
- Times are in Japan Standard Time.

## License

MIT
