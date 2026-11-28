// perl-deploy.dev の読み物のページ（/docs と /how-it-works）。
// トップページ（landing.html.txt）と同じ色と、同じ「2001 / 2026」の切り替えを使う。
// 本文はHTMLをそのまま書く。Perlのコードを載せるので、テンプレートリテラルの「${」とバッククォートは本文に入れないこと

const STYLE = `
  :root {
    color-scheme: dark;
    --bg: #07090d; --panel: #0e1218; --line: #1d2531; --text: #e9edf3; --muted: #8592a6;
    --sand: #f0b45a; --cyan: #5fd7e6; --green: #6fdc8c;
    --mono: "SF Mono", ui-monospace, Menlo, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif;
  }
  * { box-sizing: border-box; }
  html { background: var(--bg); scroll-behavior: smooth; }
  body { margin: 0; color: var(--text); font: 16px/1.7 var(--sans); -webkit-font-smoothing: antialiased; background: var(--bg); }
  main { max-width: 780px; margin: 0 auto; padding: 0 20px 80px; }
  a { color: var(--cyan); text-decoration: none; }
  a:hover { text-decoration: underline; }
  code, pre, kbd { font-family: var(--mono); }

  nav { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 22px 0; }
  .brand { font-weight: 700; letter-spacing: -.01em; font-size: 17px; color: var(--text); white-space: nowrap; }
  .brand:hover { text-decoration: none; }
  .brand span { margin-right: 8px; }
  .right { display: flex; align-items: center; gap: 16px; font-size: 14px; }
  .right a { color: var(--muted); }
  .right a:hover, .right a[aria-current] { color: var(--text); text-decoration: none; }
  .era {
    font: 12px/1 var(--mono); color: var(--muted); background: transparent; border: 1px solid var(--line);
    padding: 7px 10px; border-radius: 999px; cursor: pointer;
  }
  .era:hover { color: var(--text); border-color: var(--muted); }

  h1 { margin: 40px 0 0; font-size: clamp(38px, 8vw, 60px); line-height: 1.05; letter-spacing: -.04em; font-weight: 800; text-wrap: balance; }
  .lead { margin: 16px 0 0; color: var(--muted); font-size: 18px; text-wrap: pretty; }
  .toc { margin: 32px 0 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 8px; }
  .toc a {
    display: block; font: 13px/1 var(--mono); color: var(--muted); border: 1px solid var(--line); background: var(--panel);
    padding: 9px 11px; border-radius: 8px;
  }
  .toc a:hover { color: var(--text); text-decoration: none; border-color: var(--muted); }
  h2 {
    margin: 64px 0 0; padding-top: 28px; border-top: 1px solid var(--line);
    font-size: clamp(24px, 4vw, 30px); letter-spacing: -.025em; line-height: 1.2; scroll-margin-top: 12px;
  }
  h3 { margin: 32px 0 0; font-size: 18px; letter-spacing: -.01em; }
  p, ul, ol { margin: 14px 0 0; color: #c4ccd8; }
  ul, ol { padding-left: 22px; }
  li { margin-top: 6px; }
  b, strong { color: var(--text); font-weight: 600; }
  :not(pre) > code { font-size: .88em; background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 2px 6px; color: var(--text); }
  pre {
    margin: 16px 0 0; padding: 16px 18px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px;
    font-size: 13.5px; line-height: 1.65; overflow-x: auto; color: #c9d3e0; scrollbar-width: thin; scrollbar-color: #2a3340 transparent;
  }
  .k { color: var(--sand); } .s { color: var(--green); } .m { color: #5d6a7d; } .u { color: var(--cyan); }
  .table { margin-top: 16px; overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; font-size: 14.5px; }
  th, td { text-align: left; vertical-align: top; padding: 10px 12px 10px 0; border-bottom: 1px solid var(--line); color: #c4ccd8; }
  th { color: var(--muted); font-weight: 500; font-size: 13px; }
  td:first-child { white-space: nowrap; color: var(--text); }
  .note {
    margin-top: 20px; padding: 16px 18px; border-radius: 12px; border: 1px solid rgba(240, 180, 90, .35);
    background: rgba(240, 180, 90, .06);
  }
  .note p:first-child { margin-top: 0; }
  footer {
    margin-top: 80px; padding-top: 26px; border-top: 1px solid var(--line); color: var(--muted); font-size: 14px;
    display: flex; flex-wrap: wrap; gap: 10px 24px; justify-content: space-between;
  }
  .retro-only { display: none; }
  @media (max-width: 560px) {
    main { padding: 0 16px 56px; }
    nav { padding: 16px 0; }
    .right { gap: 12px; }
    h1 { margin-top: 24px; }
    h2 { margin-top: 48px; }
    pre { font-size: 12px; padding: 14px; }
  }

  /* ---- 2001年のホームページ版 ---- */
  html.retro { color-scheme: light; background: #c0c0c0; }
  html.retro body { background: #c0c0c0; color: #000; font: 17px/1.55 "Times New Roman", Times, "MS PMincho", serif; -webkit-font-smoothing: auto; padding: 16px 0; }
  html.retro .retro-only { display: block; }
  html.retro main {
    max-width: 820px; width: calc(100% - 24px); background: #fff; padding: 0 24px 28px;
    border: 3px solid; border-color: #fff #555 #555 #fff; box-shadow: 0 0 0 2px #000;
  }
  html.retro a { color: #00e; text-decoration: underline; }
  html.retro code, html.retro pre, html.retro kbd { font-family: "Courier New", Courier, monospace; }
  html.retro nav { margin: 0 -24px; padding: 7px 10px; background: #000080; }
  html.retro .brand { color: #fff; font: 700 15px Verdana, Geneva, sans-serif; letter-spacing: 0; text-decoration: none; }
  html.retro .right { font: 12px Verdana, Geneva, sans-serif; }
  html.retro .right a, html.retro .right a[aria-current] { color: #fff; }
  html.retro .era {
    font: 12px Verdana, Geneva, sans-serif; color: #000; background: #c0c0c0; border-radius: 0; padding: 3px 8px;
    border: 2px solid; border-color: #fff #555 #555 #fff;
  }
  html.retro h1 { margin-top: 22px; text-align: center; font-size: clamp(34px, 8vw, 56px); letter-spacing: 0; font-weight: 700; color: #f00; }
  html.retro .lead { color: #000; text-align: center; }
  html.retro .toc { justify-content: center; gap: 4px 12px; margin-top: 18px; }
  html.retro .toc a { font: 17px "Times New Roman", Times, serif; color: #00e; background: none; border: 0; padding: 0; border-radius: 0; }
  html.retro .toc a::before { content: "["; } html.retro .toc a::after { content: "]"; }
  html.retro h2 { margin-top: 32px; padding-top: 20px; border-top: 4px ridge #bbb; letter-spacing: 0; color: #000080; }
  html.retro h3 { color: #f00; letter-spacing: 0; }
  html.retro p, html.retro ul, html.retro ol, html.retro th, html.retro td, html.retro td:first-child { color: #000; }
  html.retro b, html.retro strong { color: #000; font-weight: 700; }
  html.retro :not(pre) > code { background: #ffc; border: 0; border-radius: 0; padding: 0 3px; color: #000; }
  html.retro pre { background: #fff; color: #000; border-radius: 0; border: 2px solid; border-color: #555 #dfdfdf #dfdfdf #555; scrollbar-color: auto; }
  html.retro .k { color: #00f; } html.retro .s { color: #008000; } html.retro .m { color: #808080; } html.retro .u { color: #00e; }
  html.retro table { border: 2px outset #999; }
  html.retro th, html.retro td { border: 1px solid #999; padding: 6px 10px; }
  html.retro th { background: #dfdfdf; font-weight: 700; font-size: 16px; }
  html.retro .note { background: #ff9; border: 4px double #f00; border-radius: 0; }
  html.retro footer { margin-top: 32px; padding-top: 16px; border-top: 4px ridge #bbb; color: #000; font-size: 16px; justify-content: center; text-align: center; }
  @media (max-width: 560px) {
    html.retro main { padding: 0 14px 22px; }
    html.retro nav { margin: 0 -14px; }
  }
`;

const ERA_EARLY = `
  try {
    const query = new URLSearchParams(location.search);
    const era = query.has("2001") ? "2001" : query.has("2026") ? "2026" : localStorage.getItem("era");
    if (era === "2001") document.documentElement.classList.add("retro");
  } catch {}
`;

const ERA_BUTTON = `
  const era = document.getElementById("era");
  const root = document.documentElement;
  const label = () => (era.textContent = root.classList.contains("retro") ? "2026" : "2001");
  era.addEventListener("click", () => {
    const retro = root.classList.toggle("retro");
    try {
      localStorage.setItem("era", retro ? "2001" : "2026");
    } catch {}
    label();
  });
  label();
`;

const escapeAttr = (text) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

/** 読み物のページ1枚ぶんのHTML。internals は「仕組み」のページを公開しているかどうか */
function layout({ path, title, description, body, internals }) {
  const link = (href, text) => `<a href="${href}"${href === path ? ' aria-current="page"' : ""}>${text}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Perl Deploy</title>
<meta name="description" content="${escapeAttr(description)}">
<link rel="canonical" href="https://perl-deploy.dev${path}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Perl Deploy">
<meta property="og:title" content="${escapeAttr(title)} · Perl Deploy">
<meta property="og:description" content="${escapeAttr(description)}">
<meta property="og:url" content="https://perl-deploy.dev${path}">
<meta property="og:image" content="https://perl-deploy.dev/og.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🐪</text></svg>">
<script>${ERA_EARLY}</script>
<style>${STYLE}</style>
</head>
<body>
<main>
  <nav>
    <a class="brand" href="/"><span>🐪</span>Perl Deploy</a>
    <div class="right">
      ${link("/docs", "Docs")}
      ${internals ? link("/how-it-works", "How it works") : ""}
      <button class="era" id="era" type="button" title="Switch the look of this page">2001</button>
    </div>
  </nav>
${body}
  <footer>
    <div><a href="/">perl-deploy.dev</a> · ${link("/docs", "Docs")}${internals ? " · " + link("/how-it-works", "How it works") : ""}</div>
    <div class="retro-only">Sorry, this homepage is Perl only.</div>
    <div>Perl 5.44 · Built with <a href="https://hono.dev">Hono</a></div>
  </footer>
</main>
<script>${ERA_BUTTON}</script>
</body>
</html>
`;
}

/** 使い方。仕組み（何の上で動いているか）には触れない */
export function docsPage({ deadline, internals }) {
  const guest = deadline
    ? `<p>Guest deploys are open until <b>${deadline} (JST)</b>. This is a limited-time experiment, and
       <b>all guest apps are deleted after that</b>.</p>
       <p>An app may also be removed earlier without notice. Once a name is free again, anyone can deploy a different app
       under it, so do not expect a URL to keep showing the same app.</p>`
    : `<p>Guest deploys are closed. Deploying now needs a token.</p>`;
  const body = `
  <h1>Docs</h1>
  <p class="lead">Everything the <code>perl-deploy</code> command does. It is one page, because there is not much to it.</p>
  <ul class="toc">
    <li><a href="#quick-start">Quick start</a></li>
    <li><a href="#psgi">PSGI</a></li>
    <li><a href="#cgi">CGI</a></li>
    <li><a href="#names">Names and URLs</a></li>
    <li><a href="#commands">Commands</a></li>
    <li><a href="#config">Config file</a></li>
    <li><a href="#guest">Guest access</a></li>
    <li><a href="#limits">Limits</a></li>
  </ul>

  <h2 id="quick-start">Quick start</h2>
  <p>You need Node.js 20 or later. PSGI apps also need <code>perl</code> on your machine; CGI scripts do not.
     There is no account to make.</p>
<pre><span class="m">$</span> npx perl-deploy app.psgi

  🐪 <span class="s">Deployed!</span>  hello v1
     <span class="m">app.psgi · 1 file · 0.2KB · in 1.84s</span>

  <span class="u">➜  https://hello.perl-deploy.dev/</span></pre>
  <p>Run it again to update the app. The version number goes up, and the URL stays the same.
     In a terminal, press <kbd>b</kbd> after a deploy to open the app in your browser.</p>
  <p>If you deploy often, install it once with <code>npm install -g perl-deploy</code> and type <code>perl-deploy</code>.</p>

  <h2 id="psgi">PSGI</h2>
  <p>Any file that returns a PSGI application deploys as it is.</p>
<pre><span class="m"># app.psgi</span>
<span class="k">my</span> $app = <span class="k">sub</span> {
    <span class="k">my</span> $env = <span class="k">shift</span>;
    <span class="k">return</span> [ <span class="s">200</span>, [ <span class="s">'Content-Type'</span> =&gt; <span class="s">'text/plain'</span> ], [ <span class="s">"Hello, Perl!\\n"</span> ] ];
};</pre>
  <h3>What is sent</h3>
  <ul>
    <li>The file you name.</li>
    <li><code>lib/</code>, <code>templates/</code>, <code>public/</code> and <code>cpanfile</code> next to it.</li>
    <li>The CPAN modules the app uses. The app is loaded once with your local <code>perl</code>, and the modules it
        pulled in are bundled. You do not list them anywhere.</li>
  </ul>
  <p>That is why a Mojolicious app deploys the same way as a plain one:</p>
<pre><span class="k">use</span> Mojolicious::Lite -signatures;

get <span class="s">'/'</span> =&gt; <span class="k">sub</span> ($c) {
    $c-&gt;render(text =&gt; <span class="s">'Hello Mojolicious!'</span>);
};

app-&gt;start;</pre>
  <h3>Modules in other places</h3>
  <p><code>lib/</code> and <code>local/</code> in the app directory are picked up without asking. For anything else, the options
     work like the ones you already know:</p>
<pre><span class="m">$</span> perl-deploy -Ilib -L local eg/app.psgi</pre>
  <p><code>-I &lt;dir&gt;</code> is the same as <code>plackup -I</code>. <code>-L &lt;dir&gt;</code> takes a directory made by
     <code>cpanm -L &lt;dir&gt;</code>.</p>
  <h3>Previewing</h3>
  <p>Perl Deploy only deploys. To try the app locally, use <code>plackup app.psgi</code>, as you always have.</p>

  <h2 id="cgi">CGI</h2>
  <p>Point it at a directory of CGI scripts, or at the zip you downloaded. You do not need to unzip it.</p>
<pre><span class="m">$</span> npx perl-deploy --cgi ./bbs
<span class="m">$</span> npx perl-deploy bbs.zip

  🐪 <span class="s">Deployed!</span>  bbs v1
     <span class="m">bbs.zip (CGI) · 12 files · 38.4KB · in 1.41s</span>

     <span class="s">admin.cgi</span> <span class="m">← executable</span>
     <span class="s">bbs.cgi</span> <span class="m">← executable</span>
     <span class="u">index.html</span> <span class="m">← top page</span>
     <span class="m">data/ (3 files)</span>

  <span class="u">➜  https://bbs.perl-deploy.dev/</span></pre>
  <ul>
    <li><b>No chmod.</b> Every <code>*.cgi</code> file that starts with <code>#!</code> runs. The path after <code>#!</code> does not matter.</li>
    <li><b>Written files are kept.</b> Counters, logs and posts are still there on the next request.</li>
    <li><b>No file locking needed.</b> Requests to one app run one at a time, so two visitors never write the same file at once.</li>
    <li><b><code>.htaccess</code> is respected</b> when it says <code>deny from all</code>. Data directories stay private.</li>
    <li><b><code>CGI.pm</code> is there</b>, for the scripts that expect it.</li>
    <li>Other files (HTML, images, CSS) are served as static files. When there is an <code>index.html</code>, that is the
        page the command opens; otherwise it opens the main script.</li>
  </ul>

  <h2 id="names">Names and URLs</h2>
  <p>Every app gets <code>https://&lt;name&gt;.perl-deploy.dev</code>. The name is the directory the app is in, or the folder
     inside the zip. To choose it yourself:</p>
<pre><span class="m">$</span> perl-deploy app.psgi --name blog
<span class="m">$</span> perl-deploy bbs.zip -n my-bbs</pre>
  <p>Names start with a letter and use lowercase letters, digits and hyphens, up to 40 characters. If the name is already taken by someone else, the command asks you for
     another one. If it is yours, the app is updated.</p>

  <h2 id="commands">Commands</h2>
  <div class="table"><table>
    <tr><th>Command</th><th></th></tr>
    <tr><td><code>perl-deploy [app.psgi]</code></td><td>Deploy a PSGI app. Without a file, <code>app.psgi</code> in the current directory.</td></tr>
    <tr><td><code>perl-deploy --cgi [dir]</code></td><td>Deploy a directory of CGI scripts.</td></tr>
    <tr><td><code>perl-deploy &lt;file.zip&gt;</code></td><td>Deploy a zip of CGI scripts.</td></tr>
    <tr><td><code>perl-deploy list</code></td><td>List your apps.</td></tr>
    <tr><td><code>perl-deploy delete [name]...</code></td><td>Delete apps, including the files they wrote. Without a name, pick them from a list. <code>-y</code> skips the question.</td></tr>
    <tr><td><code>perl-deploy tail [name]</code></td><td>Stream requests, Perl errors and <code>warn</code> output.</td></tr>
  </table></div>
  <div class="table"><table>
    <tr><th>Option</th><th></th></tr>
    <tr><td><code>-n, --name &lt;name&gt;</code></td><td>App name, which becomes the subdomain.</td></tr>
    <tr><td><code>--cgi</code></td><td>CGI mode. Implied for a zip.</td></tr>
    <tr><td><code>-I &lt;dir&gt;</code></td><td>Bundle a module directory. Repeatable.</td></tr>
    <tr><td><code>-L &lt;dir&gt;</code></td><td>Bundle modules installed with <code>cpanm -L &lt;dir&gt;</code>.</td></tr>
    <tr><td><code>-o, --open</code></td><td>Open the app in the browser after deploying.</td></tr>
    <tr><td><code>-h, --help</code></td><td>Show the help.</td></tr>
  </table></div>
  <p>When something is wrong, <code>perl-deploy tail</code> is the first place to look. A Perl error in production shows up there
     with its message and line number.</p>

  <h2 id="config">Config file</h2>
  <p>Optional. Put <code>perl-deploy.jsonc</code> in the app directory when you want the settings to live with the app.</p>
<pre>{
  <span class="s">"name"</span>: <span class="s">"my-app"</span>,      <span class="m">// app name</span>
  <span class="s">"include"</span>: [<span class="s">"data"</span>],   <span class="m">// extra files and directories to send</span>
  <span class="s">"persist"</span>: <span class="k">true</span>,       <span class="m">// keep files written by Perl (PSGI apps; CGI always keeps them)</span>
  <span class="s">"deps"</span>: <span class="k">false</span>          <span class="m">// do not bundle CPAN modules automatically</span>
}</pre>

  <h2 id="guest">Guest access</h2>
  <p>Without a token you deploy as a guest. There is no sign-up.</p>
  <ul>
    <li>Up to <b>3 apps</b> per machine, about 4MB each.</li>
    <li><b>Only the machine that deployed an app can update or delete it.</b> The command keeps a random ID in
        <code>~/.config/perl-deploy/guest.json</code>. If you lose that file, you lose control of your apps.</li>
    <li>A few names are reserved and cannot be taken.</li>
  </ul>
  <div class="note">${guest}</div>

  <h2 id="limits">Limits</h2>
  <ul>
    <li><b>Pure-Perl modules only.</b> XS modules cannot be bundled. The command warns you when it finds one.</li>
    <li><b>No outbound network requests.</b> Apps cannot call other servers.</li>
    <li><b>No streaming.</b> Streaming and delayed PSGI responses are not supported.</li>
    <li><b>Request bodies up to 48KB.</b> Enough for a form post, not for a file upload.</li>
    <li><b>Apps that write files handle about 6 requests per second</b>, because their requests run one at a time.</li>
    <li><b>The first request after a deploy takes a second or two.</b> After that, responses are fast.</li>
    <li><b>Times are in Japan Standard Time.</b></li>
  </ul>
`;
  return layout({
    path: "/docs",
    title: "Docs",
    description: "How to deploy PSGI apps, Mojolicious apps and CGI scripts with the perl-deploy command.",
    body,
    internals,
  });
}

/** 仕組み。何の上で動いているかを明かすページなので、SHOW_INTERNALS を立てるまでは出さない */
export function internalsPage() {
  const body = `
  <h1>How it works</h1>
  <p class="lead">Perl Deploy runs your Perl on Cloudflare Workers. There is no server, no container and no
     <code>perl</code> binary. Here is what is there instead.</p>
  <ul class="toc">
    <li><a href="#picture">The picture</a></li>
    <li><a href="#wasm">Perl is WebAssembly</a></li>
    <li><a href="#isolate">One sandbox per app</a></li>
    <li><a href="#modes">Two ways to run</a></li>
    <li><a href="#files">Where files go</a></li>
    <li><a href="#cgi">CGI</a></li>
    <li><a href="#cpan">CPAN modules</a></li>
    <li><a href="#platform">The platform</a></li>
    <li><a href="#honest">What it costs</a></li>
  </ul>

  <h2 id="picture">The picture</h2>
<pre>perl-deploy (your machine)
   │  collects the app and its CPAN modules, sends them in one request
   ▼
perl-deploy.dev          one Worker, written with Hono
   │  stores the files in a Durable Object, one per app
   ▼
&lt;name&gt;.perl-deploy.dev   a Dynamic Worker per app:
                         Perl (WebAssembly) + your files mounted at /app</pre>
  <p>A deploy is one HTTP request that carries a few files. Nothing is built, and nothing is started. That is why it
     takes a second or two.</p>

  <h2 id="wasm">Perl is WebAssembly</h2>
  <p>The interpreter is Perl 5.44 compiled to WebAssembly: <a href="https://github.com/goccy/perl-wasm">goccy/perl-wasm</a>,
     packaged for Workers as <a href="https://www.npmjs.com/package/@sandbox-workers/perl">@sandbox-workers/perl</a>.
     It is the real <code>perl</code>, with the standard library, running inside the same V8 isolate that runs JavaScript.</p>
  <p>Your code does not change. A small Perl bridge turns the incoming request into a PSGI <code>$env</code>, calls your app,
     and hands the response back.</p>
  <p>One detail took a while. WebAssembly's C library ignores the <code>TZ</code> variable, so <code>localtime</code> always
     returned UTC and every guestbook post was nine hours off. Perl Deploy replaces <code>localtime</code> at startup. That is why
     times are in Japan Standard Time.</p>

  <h2 id="isolate">One sandbox per app</h2>
  <p>Each app runs in its own Dynamic Worker, created on demand by the
     <a href="https://developers.cloudflare.com/dynamic-workers/">Worker Loader</a>.
     The parent Worker hands it the Perl runtime and the app's files, and the app sees those files at <code>/app</code>.</p>
  <p>An app cannot see another app's files, and it has no network access. This is what makes it reasonable to run code from
     strangers, including a zip written in 2001.</p>

  <h2 id="modes">Two ways to run</h2>
  <div class="table"><table>
    <tr><th></th><th>Apps that only read</th><th>Apps that write files</th></tr>
    <tr><td>Which</td><td>PSGI apps, by default</td><td>CGI, or <code>"persist": true</code></td></tr>
    <tr><td>Where</td><td>A Dynamic Worker</td><td>Inside the app's Durable Object</td></tr>
    <tr><td>Requests</td><td>In parallel</td><td>One at a time</td></tr>
    <tr><td>Interpreter</td><td>Kept warm between requests</td><td>Fresh for every request</td></tr>
  </table></div>
  <p>The first kind behaves like a persistent PSGI server: the app is loaded once and then answers many requests.
     The second kind behaves like CGI always did: start, run, exit.</p>

  <h2 id="files">Where files go</h2>
  <p>Each app has one <a href="https://developers.cloudflare.com/durable-objects/">Durable Object</a>. It holds the deployed
     files, and for apps that write, the files Perl created. They are rows in the object's SQLite database.</p>
  <p>Before a request, the files are mounted into Perl's file system. After it, the files that changed are written back.
     Because the object handles one request at a time, two requests never write the same file at once. The old scripts call
     <code>flock</code>; here it has nothing to do.</p>

  <h2 id="cgi">CGI</h2>
  <p>CGI scripts are not run as processes. A small adapter wraps each <code>*.cgi</code> file as a PSGI app: it sets the
     environment variables, feeds the request body to <code>STDIN</code>, captures <code>STDOUT</code>, and parses the headers
     the script printed. The script cannot tell the difference.</p>
  <p>The <code>#!/usr/local/bin/perl</code> line is ignored, file permissions do not exist, and <code>.htaccess</code> files with
     <code>deny from all</code> are honored before a request reaches Perl. Everything that is not a script is served as a static file.</p>

  <h2 id="cpan">CPAN modules</h2>
  <p>Nothing is installed on the server side. The <code>perl-deploy</code> command loads your app once with your local
     <code>perl</code>, sees which module files it pulled in, and sends those files along with the app.</p>
  <p>This only works for pure-Perl modules. XS modules are compiled for your machine and cannot run in WebAssembly, so they are
     left out. Mojolicious falls back to pure Perl on its own.</p>

  <h2 id="platform">The platform</h2>
  <p>The parent Worker is a <a href="https://hono.dev">Hono</a> app. It serves this site, the deploy API and a dashboard, and
     routes <code>&lt;name&gt;.perl-deploy.dev</code> to the right app. A second Durable Object is the registry: who owns which
     name, and how many deploys there have been. That count is pushed over a WebSocket, so a page can watch it move.</p>
  <p>The command line tool is a single Node.js file with no dependencies. It even reads zip files by itself.</p>

  <h2 id="honest">What it costs</h2>
  <ul>
    <li>A deploy takes 1.5 to 3.5 seconds, depending on how many files there are.</li>
    <li>The first request to a freshly deployed app takes a second or two, while Perl starts. After that, a small app answers
        in well under half a second.</li>
    <li>Apps that write files handle about 6 requests per second.</li>
    <li>No XS, no outbound requests, no streaming. See <a href="/docs#limits">the limits</a>.</li>
  </ul>
  <p>This is an experiment made for a lightning talk at YAPC::Tokyo 2026. The source is at
     <a href="https://github.com/yusukebe/perl-deploy">github.com/yusukebe/perl-deploy</a>.</p>
`;
  return layout({
    path: "/how-it-works",
    title: "How it works",
    description: "Perl compiled to WebAssembly, one sandbox per app, and files stored in SQLite. What happens when you run perl-deploy.",
    body,
    internals: true,
  });
}
