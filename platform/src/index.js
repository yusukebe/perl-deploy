// Perl Deploy の親Worker。
// Perlランタイムを抱えておき、デプロイされたアプリごとに Dynamic Worker を立ち上げてリクエストを渡す。
//
//   PUT  https://perl-deploy.dev/__deploy/<name>   アプリをデプロイ（要トークン）
//   ANY  https://<name>.perl-deploy.dev/*          デプロイ済みアプリを実行
//   ANY  https://perl-deploy.dev/~<name>/*         同上（サブドメインが使えない環境向け）
//   GET  https://perl-deploy.dev/dashboard         管理画面（要トークン）
import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { dashboard } from "./dashboard.js";
import { docsPage, internalsPage } from "./pages.js";
import engineWasm from "./generated/engine.wasm.bin";
import stdlib from "./generated/stdlib.bin";
import runtimeJs from "./generated/runtime.txt";
import httpJs from "./generated/http.txt";
import bridgePl from "./generated/bridge.txt";
import appMainJs from "./app-main.js.txt";
import landingHtml from "./landing.html.txt";
import ogImage from "./og.png.bin";
import buildId from "./generated/build-id.txt";
import vendorJson from "./generated/vendor.txt";

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
// 「__」で始まる名前は、サイト自身が使うアプリ（トップページのカウンタ __visitor など）のためのもの。
// ふつうの名前には「_」が使えないので、誰のアプリともぶつからない。管理者だけがデプロイでき、
// 削除も上書きも強制の指定が無ければ断り、perl-deploy list にも --all を付けないと出ない
const SYSTEM_NAME_PATTERN = /^__[a-z][a-z0-9-]{0,37}$/;
const isSystemName = (name) => SYSTEM_NAME_PATTERN.test(name);
const isValidName = (name) => NAME_PATTERN.test(name) || isSystemName(name);
const RESERVED_NAMES = new Set([
  "www", "api", "admin", "deploy", "cgi-bin", "dashboard", "login", "auth", "account", "app", "apps",
  "docs", "blog", "status", "support", "help", "mail", "ftp", "static", "assets", "cdn", "perl-deploy",
]);
// ゲストには取らせない名前（管理者は使える）。イベントや言語、関係するプロジェクトの名前をかたられないように
const GUEST_RESERVED_NAMES = new Set([
  "yapc", "yapc-tokyo", "yapc-japan", "yapcjapan", "yapc2026", "perl", "perl5", "perl6", "perl7", "raku", "cpan", "metacpan",
  "plack", "psgi", "cgi", "mojolicious", "mojo", "hono", "honojs", "pono", "kent", "kent-web", "kentweb",
  "cloudflare", "workers", "yusukebe", "larry", "camel", "official",
  // サイトやREADME、発表で例として出している名前。そのURLを開いた人が、他人のアプリに行き着かないように
  "your-app", "yourapp", "my-app", "myapp", "hello", "counter", "bbs", "example",
  "counter-yapc", "bbs-yapc", "chat-yapc", "daycount", "light", "robo", "dream",
  // Perl のまわりの名前
  "perldeploy", "pause", "perldoc", "perlmonks", "perlbrew", "plenv", "cpanm", "carton", "dancer", "catalyst", "amon2", "kossy",
  "jpa", "tpf", "perlfoundation", "yapc-asia", "yapcasia", "wada", "yusuke", "sandbox", "sandbox-workers", "workerd", "wrangler",
  // よく知られたサービスの名前（偽のログイン画面などに使われやすい）
  "github", "google", "gmail", "apple", "icloud", "amazon", "aws", "microsoft", "facebook", "meta", "twitter", "x", "instagram",
  "line", "paypal", "stripe", "anthropic", "claude", "openai", "chatgpt", "npm", "npmjs", "node", "nodejs", "deno", "bun",
  "vercel", "netlify", "fastly", "heroku",
  // 公式の窓口に見える名前
  "root", "administrator", "security", "abuse", "billing", "payment", "pay", "signin", "signup", "register", "secure", "verify",
  "password", "wallet", "bank", "webmail", "email", "news", "info", "contact", "about", "home", "index", "internal", "system",
]);
// 名前の頭がこれで始まるものも、ゲストには取らせない（yapc-2026-official や perl-deploy-login のような、かたる名前）
const GUEST_RESERVED_PREFIX = /^(yapc|perl-?deploy|yusukebe|cloudflare|official)/;
const isGuestReserved = (name) => GUEST_RESERVED_NAMES.has(name) || GUEST_RESERVED_PREFIX.test(name);

// 期間限定のゲスト開放。トークンを持たない人も、GUEST_UNTIL（wrangler.jsonc）までは自分のアプリをデプロイできる。
// ゲストは端末ごとのID（CLIが作る）で見分け、自分のアプリだけ更新・削除できる。
// すぐ止めたいときは GUEST_UNTIL を空にして再デプロイする
const ADMIN = "admin";
const GUEST_LIMITS = { perOwner: 3, total: 500 };
const GUEST_MAX_BUNDLE_BYTES = 6 * 1024 * 1024; // base64で膨らんだJSONの大きさ（中身は約4MB）

/**
 * リクエストの送り主を決める。{ admin, owner } か、断る理由 { error, status } を返す。
 *   Authorization: Bearer <デプロイ用トークン>  … 管理者。何でもできる
 *   Authorization: Guest <32桁の16進数>         … ゲスト。開放期間中だけ
 */
async function identify(request, env) {
  const header = request.headers.get("authorization") ?? "";
  if (env.DEPLOY_TOKEN && header === `Bearer ${env.DEPLOY_TOKEN}`) return { admin: true, owner: ADMIN };
  const match = header.match(/^Guest ([a-f0-9]{32})$/);
  if (!match) return { error: "Invalid deploy token", status: 401 };
  const until = Date.parse(env.GUEST_UNTIL ?? "");
  if (!until) return { error: "Perl Deploy is not open to guests. A deploy token is required", status: 401 };
  if (Date.now() >= until) {
    return { error: `Guest deploys ended on ${guestDeadline(until)}. Thank you for trying Perl Deploy!`, status: 403 };
  }
  // IDそのものは保存しない（持ち主の証明に使うので、漏れると他人に操作される）
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1]));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { admin: false, owner: `guest:${hex.slice(0, 24)}`, until };
}

/** 終了日を日本時間で表す（Dec 6 のような形）。期限は「その日の終わり」なので1秒前の日付を使う。 */
function guestDeadline(until) {
  return new Date(until - 1000).toLocaleDateString("en-US", { timeZone: "Asia/Tokyo", month: "short", day: "numeric" });
}

/** アプリの持ち主。持ち主の記録が無いのは、ゲスト開放より前に管理者がデプロイしたもの。 */
async function ownerOf(env, name) {
  return (await env.REGISTRY.getByName("global").owner(name)) ?? ADMIN;
}
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024; // base64で膨らんだJSONの大きさ
const APP_CPU_MS = 5000;
const FACET = "app";
const MAX_LOGS = 500;
const MAX_STAT_SOCKETS = 300; // 数字を受け取る WebSocket の同時接続数
const STALE = "perl-deploy: stale code";
const CHECK_HEADER = "x-perl-deploy-check";
const BASE_HEADER = "x-perl-deploy-base";
// Perlソースへ埋め込むので、エントリのパスは安全な文字だけに限る
const ENTRY_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/;

/**
 * /app にあるアプリ本体を読み込み、PSGIアプリ（コードリファレンス）を返すPerlソース。
 * lib/ のモジュールと、CLIが同梱した依存モジュール（local/lib/perl5）を use できる。
 * check が真なら、読み込めることだけ確かめて、アプリ本体は呼ばない。
 */
// アプリから見た時刻の地域。何もしないとUTCになり、掲示板などの時刻が9時間ずれる。
// Wasm版のCライブラリは地域に対応しておらず、環境変数 TZ を立てても localtime はUTCのまま。
// そこでアプリを読み込む前に、Perlの localtime を「ずらした gmtime」に差し替える。
// （C側で時刻を扱う POSIX::mktime や strftime の %Z %z には効かない）
const TIMEZONE = { name: "JST-9", offsetSeconds: 9 * 3600 };
const TIMEZONE_SETUP = [
  `$ENV{TZ} ||= '${TIMEZONE.name}';`,
  `BEGIN { *CORE::GLOBAL::localtime = sub (;$) { my $t = (@_ ? $_[0] : time) + ${TIMEZONE.offsetSeconds}; wantarray ? gmtime($t) : scalar gmtime($t) }; }`,
].join("\n");

function loaderSource(entry, check = false) {
  return [
    TIMEZONE_SETUP,
    "chdir '/app';",
    "unshift @INC, '/app/lib', '/app/local/lib/perl5', '/app';",
    // plackup と同じく PLACK_ENV を立てる（Mojolicious などはこれを見てPSGIとして振る舞う）
    "$ENV{PLACK_ENV} ||= 'deployment';",
    `my $app = do '/app/${entry}';`,
    "die $@ if $@;",
    'die "cannot read app: $!" unless defined $app;',
    `die "${entry} did not return a PSGI application (code reference)" unless ref($app) eq 'CODE';`,
    check ? "sub { [204, [], []] };" : "$app;",
  ].join("\n");
}

/**
 * CGIスクリプトをPSGIアプリとして包むPerlソース（CGI::Emulate::PSGI と同じ役割）。
 * どのスクリプトを動かすかは SCRIPT_NAME で決まる（振り分けは Dynamic Worker 側のJSが行う）。
 * リクエストごとにまっさらなPerlで動かす前提なので、スクリプトは do で普通に実行するだけでよい。
 */
const CGI_ADAPTER = String.raw`
BEGIN {
    # exit でPerlごと終わらないよう、例外に置き換える（スクリプトを読み込む前に差し替える必要がある）
    *CORE::GLOBAL::exit = sub { die bless({ code => $_[0] // 0 }, 'PerlDeploy::Exit') };
}
sub {
    my ($env) = @_;
    my $script = $env->{SCRIPT_NAME};
    $script =~ s{^/~[^/]+}{};    # /~name/ の形で公開しているときの先頭部分は、ファイルの場所には含まれない
    $script =~ s{^/+}{};
    my ($dir, $file) = $script =~ m{^(.*/)?([^/]+)$};
    $dir = '/app/' . ($dir // '');
    chdir $dir or die "cannot chdir to $dir: $!";

    # CGIの環境変数
    local %ENV = (
        %ENV,
        GATEWAY_INTERFACE => 'CGI/1.1',
        SERVER_SOFTWARE   => 'Perl Deploy',
        SCRIPT_FILENAME   => $dir . $file,
        HTTPS             => ($env->{'psgi.url_scheme'} eq 'https' ? 'on' : 'off'),
        (map { $_ => $env->{$_} } grep { !ref $env->{$_} && !/^psgi/ && defined $env->{$_} } keys %$env),
    );
    delete $ENV{PERL_DEPLOY_REQUEST};
    delete $ENV{PERL_DEPLOY_APP};

    # 標準入力にリクエスト本文を、標準出力の先にバッファを置く
    my $input = do { local $/; my $fh = $env->{'psgi.input'}; <$fh> } // '';
    my $output = '';
    my $error;
    {
        local *STDIN;
        local *STDOUT;
        open STDIN, '<', \$input or die "cannot open STDIN: $!";
        open STDOUT, '>', \$output or die "cannot open STDOUT: $!";
        local $0 = $file;
        # 引数の無い関数の中で実行する。昔のスクリプトは &foo; の形（今の引数を引き継いで呼ぶ）をよく使い、
        # スクリプトの一番外側では引数が空であることを前提にしている。この関数の引数（$env）を見せてはいけない
        sub { package main; do "./$file" }->();
        $error = $@ || (-e "./$file" ? '' : "cannot read $file: $!");
        close STDOUT;
    }
    die $error if $error && !(ref $error && ref $error eq 'PerlDeploy::Exit');

    # CGIの出力（ヘッダ、空行、本文）をPSGIのレスポンスにする
    my ($head, $body) = split /\r?\n\r?\n/, $output, 2;
    die "$file did not print CGI headers" unless defined $body;
    my $status = 200;
    my @headers;
    for my $line (split /\r?\n/, $head) {
        my ($name, $value) = $line =~ /^([^:\s]+):\s*(.*)$/ or next;
        if (lc $name eq 'status') { ($status) = $value =~ /^(\d{3})/ }
        else { push @headers, $name, $value }
    }
    $status = 302 if $status == 200 && grep { lc eq 'location' } @headers[grep { !($_ % 2) } 0 .. $#headers];
    return [$status, \@headers, [$body]];
};
`;

// CGIモードのアプリに持たせるPerlモジュール（CGI.pm など）。アプリからは /app/.perl-deploy/lib に見える。
// ドットで始まる場所なので、HTTPで外から読まれることはない
const VENDOR_DIR = ".perl-deploy/lib";
const VENDOR_FILES = Object.fromEntries(
  Object.entries(JSON.parse(vendorJson)).map(([path, body]) => [`${VENDOR_DIR}/${path}`, body]),
);

/** 短い文字列ハッシュ（FNV-1a）。 */
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

// Dynamic Worker は ID ごとにキャッシュされ、同じIDには必ず同じコードを渡す決まりになっている。
// ランタイム一式の版（buildId）に加えて、このファイルが持つPerlソースの中身もIDに混ぜる。
// 混ぜないと、ここを書き換えても動作中のアプリは古いソースのまま動き続ける
const CODE_ID = `${buildId}-${hash(CGI_ADAPTER + loaderSource("x") + loaderSource("x", true))}-4`;

/**
 * デプロイ1回ごとに違う値。版の番号だけでは足りない: アプリを消すと版は 1 に戻るので、
 * 消して同じ名前でデプロイし直すと「名前:1」が重なり、消す前のコードが使い回されてしまう。デプロイした時刻も合わせる。
 */
const buildOf = (meta) => `${meta.version}.${meta.deployedAt ?? 0}`;

/**
 * アプリ1つ分の Dynamic Worker を用意する。
 * IDにアプリのビルド（buildOf）とランタイムの版を含める。同じIDなら温まっているisolateが使い回され、コールバックは呼ばれない。
 */
function loadApp(env, name, build, getBundle) {
  return env.LOADER.get(`${name}:${build}:${CODE_ID}`, async () => {
    const { entry, files, cgi, persist } = await getBundle();
    // 読み込み先は、アプリが -L で持ち込んだもの → 同梱のCGI.pmなど の順（アプリ側が持っていればそちらが優先）
    const loader = cgi
      ? `${TIMEZONE_SETUP}\nchdir '/app';\nunshift @INC, '/app/local/lib/perl5';\npush @INC, '/app/${VENDOR_DIR}';\n${CGI_ADAPTER}`
      : loaderSource(entry);
    // CGIは実行するまで中身を読み込まないので、起動チェックは素通しにする
    const checkLoader = cgi ? "sub { [204, [], []] };" : loaderSource(entry, true);
    return {
      compatibilityDate: "2026-11-01",
      mainModule: "main.js",
      modules: {
        "main.js": appMainJs,
        "runtime.js": runtimeJs,
        "http.js": httpJs,
        "bridge.pl": { text: bridgePl },
        "engine.wasm": { wasm: engineWasm },
        "stdlib.bin": { data: stdlib },
        "bundle.json": { json: { files: cgi ? { ...VENDOR_FILES, ...files } : files, loader, checkLoader, cgi: !!cgi, code: `${build}:${CODE_ID}` } },
      },
      // 他人のPerlコードを動かすので、外部通信は遮断しCPU時間も絞る。
      // ただし書き込むアプリ（Durable Object の中で動く）には独自の上限を付けない。
      // 付けると、1リクエストごとではなく連続して処理している間の合計に効いてしまい、
      // アクセスが集中すると数十件で上限に達して Durable Object ごと落ちる。
      // 付けない場合は、Durable Object 本来の上限（リクエストが来るたびに30秒へ戻る）が働く
      globalOutbound: null,
      ...(persist ? {} : { limits: { cpuMs: APP_CPU_MS } }),
    };
  });
}

/** アプリ1つ分のファイル一式とバージョンを持つ。名前ごとに1インスタンス。 */
export class AppStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // files.body はbase64。画像などバイナリもそのまま持てるようにしている
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, body TEXT NOT NULL)");
    // リクエストごとの記録。perl-deploy tail とダッシュボードが読む
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, method TEXT, path TEXT, status INTEGER, ms INTEGER, error TEXT, output TEXT)",
    );
  }

  /** リクエスト1件の結果を記録する。直近 MAX_LOGS 件だけ残す。 */
  log({ method, path, status, ms, error, output }) {
    const { sql, kv } = this.ctx.storage;
    sql.exec(
      "INSERT INTO logs (at, method, path, status, ms, error, output) VALUES (?, ?, ?, ?, ?, ?, ?)",
      Date.now(), method, path, status, ms, error ?? null, output ?? null,
    );
    sql.exec("DELETE FROM logs WHERE id <= (SELECT MAX(id) FROM logs) - ?", MAX_LOGS);
    if (error) kv.put("lastError", { message: error, at: Date.now() });
  }

  /**
   * 記録を古い順に返す。after より新しいものだけ。after を省くと直近 limit 件。
   */
  logs({ after, limit = 50, expected } = {}) {
    this.requireCode(expected);
    const sql = this.ctx.storage.sql;
    const rows =
      after === undefined
        ? [...sql.exec("SELECT * FROM logs ORDER BY id DESC LIMIT ?", limit)].reverse()
        : [...sql.exec("SELECT * FROM logs WHERE id > ? ORDER BY id LIMIT ?", after, limit)];
    return rows;
  }

  deploy({ entry, files, persist, cgi }) {
    const { kv, sql } = this.ctx.storage;
    const version = (kv.get("meta")?.version ?? 0) + 1;
    const deployedAt = Date.now();
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM files");
      for (const [path, body] of Object.entries(files)) {
        sql.exec("INSERT INTO files (path, body) VALUES (?, ?)", path, body);
      }
      // CGIはファイルに書き込むのが普通なので、必ず persist として動かす
      kv.put("meta", { version, entry, persist: !!persist || !!cgi, cgi: !!cgi, deployedAt });
    });
    // 動いている古い版は、次のリクエストのときに fetch() が止めて新しい版を起動する。Perlが書いたデータは残る
    return { version, deployedAt };
  }

  /**
   * ファイルに書き込むアプリ（persist）の実行口。
   * アプリは、このDurable Objectの子（facet）として動き、書いたファイルは子が持つ専用のSQLiteに残る。
   */
  async fetch(request) {
    const meta = this.ctx.storage.kv.get("meta");
    if (!meta) return new Response("Not Found\n", { status: 404 });
    // 子（facet）は一度起動すると、起動時のコードのまま動き続ける。
    // アプリの版か、親Worker側のコード（ランタイムやCGIアダプタ）が変わっていたら、止めてから起動し直す
    const code = `${buildOf(meta)}:${CODE_ID}`;
    if (this.runningCode !== code) {
      this.ctx.facets.abort(FACET, new Error("code updated"));
      this.runningCode = code;
    }
    const facet = this.ctx.facets.get(FACET, () => ({
      class: loadApp(this.env, this.ctx.id.name ?? this.ctx.id.toString(), buildOf(meta), () => this.bundle()).getDurableObjectClass("App"),
    }));
    return facet.fetch(request);
  }

  /** 診断用。このDurable Objectが今どの版の親コードで動いていて、子をどの版で起動したつもりでいるか。 */
  diagnose() {
    return { parentCode: CODE_ID, runningCode: this.runningCode ?? null, meta: this.ctx.storage.kv.get("meta") ?? null };
  }

  /** Perlが書いたデータだけを消す。デプロイしたファイルは残る。 */
  resetData() {
    this.ctx.facets.delete(FACET);
  }

  meta() {
    return this.ctx.storage.kv.get("meta") ?? null;
  }

  /**
   * 親Workerが期待する版と、このDurable Objectが動いている版が違えば、自分を止める。
   * 止めると次の呼び出しで新しいコードのインスタンスが立ち上がる。
   * アクセスが途切れないDurable Objectは、親Workerをデプロイしても古いコードのまま動き続けることがあるため。
   */
  requireCode(expected) {
    if (expected && expected !== CODE_ID) this.ctx.abort(STALE);
  }

  /** リクエスト1回ごとに呼ぶ。アクセス数を数えつつメタ情報を返す。 */
  hit(expected) {
    this.requireCode(expected);
    const kv = this.ctx.storage.kv;
    const meta = kv.get("meta");
    if (!meta) return null;
    kv.put("stats", { hits: (kv.get("stats")?.hits ?? 0) + 1, lastAccessAt: Date.now() });
    return meta;
  }

  /** アプリが500を返したときのPerlのエラーを覚えておく（最後の1件）。 */
  recordError(message) {
    this.ctx.storage.kv.put("lastError", { message, at: Date.now() });
  }

  /** 直近のエラー。デプロイより前のものは返さない。 */
  lastError() {
    const { kv } = this.ctx.storage;
    const error = kv.get("lastError");
    return error && error.at >= (kv.get("meta")?.deployedAt ?? 0) ? error : null;
  }

  /** ダッシュボード用の概要。未デプロイなら null。 */
  summary() {
    const { kv, sql } = this.ctx.storage;
    const meta = kv.get("meta");
    if (!meta) return null;
    const files = this.listFiles();
    return {
      ...meta,
      fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      hits: kv.get("stats")?.hits ?? 0,
      lastAccessAt: kv.get("stats")?.lastAccessAt ?? null,
      lastError: this.lastError(),
    };
  }

  listFiles() {
    const rows = this.ctx.storage.sql.exec("SELECT path, body FROM files ORDER BY path");
    return [...rows].map(({ path, body }) => ({
      path,
      bytes: Math.floor((body.length * 3) / 4) - (body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0),
    }));
  }

  /** ファイルの中身をbase64で返す。無ければ null。 */
  readFile(path) {
    const rows = [...this.ctx.storage.sql.exec("SELECT body FROM files WHERE path = ?", path)];
    return rows[0]?.body ?? null;
  }

  destroy() {
    this.ctx.facets.delete(FACET);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM files");
      this.ctx.storage.kv.delete("meta");
      this.ctx.storage.kv.delete("stats");
      this.ctx.storage.kv.delete("lastError");
      this.ctx.storage.sql.exec("DELETE FROM logs");
    });
  }

  bundle() {
    const meta = this.ctx.storage.kv.get("meta");
    if (!meta) return null;
    const files = {};
    for (const { path, body } of this.ctx.storage.sql.exec("SELECT path, body FROM files")) files[path] = body;
    return { ...meta, files };
  }
}

/** デプロイ済みアプリの名前の一覧。1つだけ存在する。 */
export class Registry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL)");
    // owner は後から足した列。NULL は管理者のもの（ゲスト開放より前からあるアプリ）
    const columns = [...sql.exec("PRAGMA table_info(apps)")].map((row) => row.name);
    if (!columns.includes("owner")) sql.exec("ALTER TABLE apps ADD COLUMN owner TEXT");
    // 接続を保つための "ping" には、休眠したまま "pong" を返す
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /**
   * 名前を確保する。すでにあれば今の持ち主を、無ければ登録して自分を返す。
   * limits があるとき（ゲスト）は、1人あたりと全体の数を超えていたら断る。
   * 「調べる」と「登録する」が1回の呼び出しなので、同時に来ても同じ名前が2人に渡ることはない。
   */
  claim(name, owner, limits) {
    const sql = this.ctx.storage.sql;
    const existing = [...sql.exec("SELECT owner FROM apps WHERE name = ?", name)][0];
    if (existing) return { owner: existing.owner ?? "admin", created: false };
    if (limits) {
      const mine = sql.exec("SELECT COUNT(*) AS n FROM apps WHERE owner = ?", owner).one().n;
      if (mine >= limits.perOwner) {
        return { error: `Guests can deploy up to ${limits.perOwner} apps. Delete one with: perl-deploy delete <name>` };
      }
      const guests = sql.exec("SELECT COUNT(*) AS n FROM apps WHERE owner LIKE 'guest:%'").one().n;
      if (guests >= limits.total) return { error: "Perl Deploy is full right now. Please try again later" };
    }
    sql.exec("INSERT INTO apps (name, created_at, owner) VALUES (?, ?, ?)", name, Date.now(), owner);
    return { owner, created: true };
  }

  /** デプロイが1回成功するたびに呼ぶ。通算の回数を返し、つないでいる画面（WebSocket）にも知らせる。 */
  countDeploy() {
    const total = (this.ctx.storage.kv.get("deploys") ?? 0) + 1;
    this.ctx.storage.kv.put("deploys", total);
    const message = JSON.stringify(this.stats());
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message);
      } catch {
        // 切れた相手は放っておく
      }
    }
    return total;
  }

  /**
   * 数字を受け取り続けたい画面が開く WebSocket（/__stats/ws）。つないだ直後に今の数字を送り、以後はデプロイのたびに送る。
   * 休眠できる形（acceptWebSocket）で受けるので、誰もデプロイしていない間は料金がかからない。
   */
  async fetch(request) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket\n", { status: 426 });
    }
    if (this.ctx.getWebSockets().length >= MAX_STAT_SOCKETS) return new Response("Too many connections\n", { status: 503 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify(this.stats()));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketClose(socket, code) {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // すでに閉じている
    }
  }

  /** 公開してよい数字だけ。アプリの名前や持ち主は含めない。 */
  stats() {
    const sql = this.ctx.storage.sql;
    return {
      deploys: this.ctx.storage.kv.get("deploys") ?? 0,
      apps: sql.exec("SELECT COUNT(*) AS n FROM apps").one().n,
      guestApps: sql.exec("SELECT COUNT(*) AS n FROM apps WHERE owner LIKE 'guest:%'").one().n,
    };
  }

  owner(name) {
    const row = [...this.ctx.storage.sql.exec("SELECT owner FROM apps WHERE name = ?", name)][0];
    return row ? (row.owner ?? "admin") : null;
  }

  remove(name) {
    this.ctx.storage.sql.exec("DELETE FROM apps WHERE name = ?", name);
  }

  /** 全アプリ。owner を渡すと、その人のものだけ。 */
  list(owner) {
    const rows = owner
      ? this.ctx.storage.sql.exec("SELECT name, owner FROM apps WHERE owner = ? ORDER BY name", owner)
      : this.ctx.storage.sql.exec("SELECT name, owner FROM apps ORDER BY name");
    return [...rows].map((row) => ({ name: row.name, owner: row.owner ?? "admin" }));
  }
}

/**
 * Durable Object への呼び出しを、「古い版だったので自分を止めた」場合に1回だけやり直す。
 * やり直しは新しいインスタンスに届く。
 */
async function withFreshStore(call) {
  try {
    return await call();
  } catch (error) {
    if (!String(error?.message ?? error).includes(STALE)) throw error;
    return await call();
  }
}

/** リクエストがどのアプリ宛てかを決める。プラットフォーム自身宛てなら name は null。 */
export function resolveApp(url, baseDomain) {
  const host = url.hostname;
  for (const suffix of ["." + baseDomain, ".localhost"]) {
    if (host.endsWith(suffix)) {
      const name = host.slice(0, -suffix.length);
      if (isValidName(name)) return { name, url, base: "" };
    }
  }
  const match = url.pathname.match(/^\/~([^/]+)(\/.*)?$/);
  if (match && isValidName(match[1])) {
    const rewritten = new URL(url);
    rewritten.pathname = match[2] ?? "/";
    return { name: match[1], url: rewritten, base: `/~${match[1]}` };
  }
  return { name: null, url };
}

export function appUrl(requestUrl, name, baseDomain) {
  const host = requestUrl.hostname;
  if (host === baseDomain) return `https://${name}.${baseDomain}/`;
  if (host === "localhost" || host === "127.0.0.1") {
    return `http://${name}.localhost${requestUrl.port ? ":" + requestUrl.port : ""}/`;
  }
  return `${requestUrl.origin}/~${name}/`;
}

async function handleDeploy(request, env, name) {
  const who = await identify(request, env);
  if (who.error) return Response.json({ error: who.error }, { status: who.status });
  if (!isValidName(name) || RESERVED_NAMES.has(name)) {
    return Response.json({ error: `Invalid app name: ${name}` }, { status: 400 });
  }
  if (!who.admin && (isGuestReserved(name) || isSystemName(name))) {
    return Response.json({ error: `${name} is reserved. Choose another name with --name` }, { status: 403 });
  }
  // サイト自身が使っているアプリは、うっかり上書きもさせない（PERL_DEPLOY_FORCE=1 を付けたときだけ通す）
  if (isSystemName(name) && new URL(request.url).searchParams.get("force") !== "1") {
    return Response.json(
      { error: `${name} is a system app that perl-deploy.dev itself uses. Set PERL_DEPLOY_FORCE=1 to deploy it` },
      { status: 409 },
    );
  }
  const body = await request.arrayBuffer();
  if (body.byteLength > (who.admin ? MAX_BUNDLE_BYTES : GUEST_MAX_BUNDLE_BYTES)) {
    const limit = who.admin ? "" : ` (guests can deploy up to ${Math.floor((GUEST_MAX_BUNDLE_BYTES * 3) / 4 / 1024 / 1024)}MB)`;
    return Response.json({ error: `The app is too large${limit}` }, { status: 413 });
  }
  let bundle;
  try {
    bundle = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return Response.json({ error: "The request body is not JSON" }, { status: 400 });
  }
  const { entry, files, persist, cgi } = bundle;
  if (cgi) {
    if (!files || !Object.keys(files).some((path) => path.endsWith(".cgi"))) {
      return Response.json({ error: "No .cgi files" }, { status: 400 });
    }
  } else if (typeof entry !== "string" || !ENTRY_PATTERN.test(entry) || typeof files?.[entry] !== "string") {
    return Response.json({ error: "The entry file is not in files" }, { status: 400 });
  }
  for (const [path, body] of Object.entries(files)) {
    if (typeof body !== "string" || path.startsWith("/") || path.split("/").includes("..")) {
      return Response.json({ error: `This file cannot be deployed: ${path}` }, { status: 400 });
    }
  }
  // 名前を確保する。すでに誰かのものなら持ち主が返る。ゲストは他人の名前を上書きできない
  const claim = await env.REGISTRY.getByName("global").claim(name, who.owner, who.admin ? null : GUEST_LIMITS);
  if (claim.error) return Response.json({ error: claim.error }, { status: 403 });
  if (!who.admin && claim.owner !== who.owner) {
    return Response.json({ error: `${name} is already taken. Choose another name with --name` }, { status: 403 });
  }
  const deployed = await env.APPS.getByName(name).deploy({ entry: cgi ? "" : entry, files, persist, cgi });
  const version = deployed.version;
  await env.REGISTRY.getByName("global").countDeploy();
  const notice = who.admin
    ? undefined
    : `Guest deploys are open until ${guestDeadline(who.until)} (JST). All guest apps will be deleted after that.`;

  // 読み込めるかだけ試す（アプリ本体は呼ばない）。失敗してもデプロイは済んでいるので、エラーを添えて返す
  const store = env.APPS.getByName(name);
  // 実際にリクエストを受けるのと同じ場所（書き込むアプリは Durable Object の中）で試すので、
  // 最初の訪問者が来る前にPerlの準備が済む
  const checkRequest = new Request("https://check.invalid/", { headers: { [CHECK_HEADER]: "1" } });
  const check =
    persist || cgi
      ? await withFreshStore(() => store.fetch(checkRequest.clone()))
      : await loadApp(env, name, buildOf(deployed), () => store.bundle()).getEntrypoint().fetch(checkRequest);
  const error = check.headers.get("x-perl-deploy-error");
  if (error !== null) {
    const message = decodeURIComponent(error);
    await store.recordError(message);
    return Response.json({ name, version, url: appUrl(new URL(request.url), name, env.BASE_DOMAIN), error: message, notice });
  }
  return Response.json({ name, version, url: appUrl(new URL(request.url), name, env.BASE_DOMAIN), notice });
}

async function handleApp(request, env, ctx, name, url, base) {
  const startedAt = Date.now();
  const store = env.APPS.getByName(name);
  const meta = await withFreshStore(() => store.hit(CODE_ID));
  if (!meta) return new Response(`Not Found: ${name} is not deployed\n`, { status: 404 });

  const forwarded = new Request(url, request);
  forwarded.headers.delete(CHECK_HEADER); // 起動チェック用のヘッダは外から使わせない
  // 圧縮はCloudflareが出口で行う。アプリ側（Mojoliciousなど）が自分でgzipすると二重になって文字化けするので、
  // 「圧縮して返してよい」という申告をアプリには見せない
  forwarded.headers.delete("accept-encoding");
  // /~name/ の形で公開しているときは、その分を SCRIPT_NAME としてアプリに伝える。
  // こうしないと、アプリが作る先頭スラッシュのURL（/css/app.css など）がサーバー直下を指してしまう
  forwarded.headers.set(BASE_HEADER, base);
  // 書き込むアプリは Durable Object の中で1つずつ順に、書き込まないアプリは並列に動かす
  const response = meta.persist
    ? await store.fetch(forwarded)
    : await loadApp(env, name, buildOf(meta), () => store.bundle()).getEntrypoint().fetch(forwarded);

  // アプリ側が付けたエラー内容とPerlの出力は記録に回し、訪問者には渡さない
  const error = response.headers.get("x-perl-deploy-error");
  const output = response.headers.get("x-perl-deploy-stderr");
  ctx.waitUntil(
    store.log({
      method: request.method,
      path: url.pathname + url.search,
      status: response.status,
      ms: Date.now() - startedAt,
      error: error === null ? null : decodeURIComponent(error),
      output: output === null ? null : decodeURIComponent(output),
    }),
  );
  if (error === null && output === null) return response;
  const headers = new Headers(response.headers);
  headers.delete("x-perl-deploy-error");
  headers.delete("x-perl-deploy-stderr");
  return new Response(response.body, { status: response.status, headers });
}

/**
 * アプリ1つを操作するAPIの入口。送り主を確かめ、そのアプリを操作してよいかを見る。
 * 続けてよければ { who, name, store, mine }、だめなら { response } を返す。
 */
async function access(c, { ownerOnly }) {
  const who = await identify(c.req.raw, c.env);
  if (who.error) return { response: c.json({ error: who.error }, who.status) };
  const name = c.req.param("name");
  if (!isValidName(name)) return { response: c.json({ error: `Invalid app name: ${name}` }, 400) };
  const store = c.env.APPS.getByName(name);
  if (!(await store.meta())) return { response: c.json({ error: `${name} is not deployed` }, 404) };
  const mine = who.admin || (await ownerOf(c.env, name)) === who.owner;
  if (ownerOnly && !mine) return { response: c.json({ error: `${name} is not your app` }, 403) };
  return { who, name, store, mine };
}

/** perl-deploy tail が1秒おきに呼ぶ。 */
async function handleLogs(c) {
  const { response, store } = await access(c, { ownerOnly: true });
  if (response) return response;
  const after = c.req.query("after");
  const entries = await withFreshStore(() =>
    store.logs({ after: after === undefined ? undefined : Number(after), limit: 100, expected: CODE_ID }),
  );
  return c.json({ entries });
}

const platform = new Hono();

platform.put("/__deploy/:name", (c) => handleDeploy(c.req.raw, c.env, c.req.param("name")));
platform.get("/__logs/:name", handleLogs);
platform.get("/__diagnose/:name", async (c) => {
  if (!c.env.DEPLOY_TOKEN || c.req.header("authorization") !== `Bearer ${c.env.DEPLOY_TOKEN}`) return c.json({ error: "unauthorized" }, 401);
  return c.json(await c.env.APPS.getByName(c.req.param("name")).diagnose());
});

// 通算のデプロイ回数とアプリの数。誰でも見られる（スライドの隅に出す「DEPLOYS」用）。名前などは返さない
platform.get("/__stats", async (c) => {
  const stats = await c.env.REGISTRY.getByName("global").stats();
  return c.json(stats, 200, { "access-control-allow-origin": "*", "cache-control": "no-store" });
});

platform.get("/__stats/ws", (c) => c.env.REGISTRY.getByName("global").fetch(c.req.raw));

// perl-deploy list。管理者には全部、ゲストには自分のものだけ
platform.get("/__apps", async (c) => {
  const who = await identify(c.req.raw, c.env);
  if (who.error) return c.json({ error: who.error }, who.status);
  const entries = await c.env.REGISTRY.getByName("global").list(who.admin ? undefined : who.owner);
  const summaries = await Promise.all(entries.map((entry) => c.env.APPS.getByName(entry.name).summary()));
  const requestUrl = new URL(c.req.url);
  const apps = entries
    .map((entry, i) => ({ ...entry, summary: summaries[i] }))
    .filter((app) => app.summary?.version)
    .map(({ name, owner, summary }) => ({
      name,
      url: appUrl(requestUrl, name, c.env.BASE_DOMAIN),
      version: summary.version,
      files: summary.fileCount,
      bytes: summary.bytes,
      hits: summary.hits,
      deployedAt: summary.deployedAt ?? null,
      lastAccessAt: summary.lastAccessAt,
      failing: !!summary.lastError,
      guest: owner !== ADMIN,
      protected: isSystemName(name),
    }));
  return c.json({ apps });
});

// デプロイ前に「その名前はもう使われているか、自分のものか」を確かめるためのもの
platform.get("/__apps/:name", async (c) => {
  const { response, name, store, mine } = await access(c, { ownerOnly: false });
  if (response) return response;
  const meta = await store.meta();
  return c.json({ name, version: meta.version, deployedAt: meta.deployedAt ?? null, mine });
});

platform.delete("/__apps/:name", async (c) => {
  const { response, name, store } = await access(c, { ownerOnly: true });
  if (response) return response;
  // サイト自身が使っているアプリ（トップページのカウンタなど）は、うっかり消せないようにする
  if (isSystemName(name) && c.req.query("force") !== "1") {
    return c.json({ error: `${name} is a system app that perl-deploy.dev itself uses. Pass --force to delete it anyway` }, 409);
  }
  await store.destroy();
  await c.env.REGISTRY.getByName("global").remove(name);
  return c.json({ deleted: name });
});

// 開放期間が終わったあとの後片付け。ゲストのアプリをまとめて消す（管理者だけ）
platform.delete("/__guests", async (c) => {
  const who = await identify(c.req.raw, c.env);
  if (!who.admin) return c.json({ error: "Invalid deploy token" }, 401);
  const registry = c.env.REGISTRY.getByName("global");
  const guests = (await registry.list()).filter((entry) => entry.owner !== ADMIN);
  for (const { name } of guests) {
    await c.env.APPS.getByName(name).destroy();
    await registry.remove(name);
  }
  return c.json({ deleted: guests.map((entry) => entry.name) });
});

platform.route("/dashboard", dashboard);
// トップページ。ふつうはHTML。端末から curl などで取りに来たときだけテキストで返す。
// 「Accept に text/html が無ければテキスト」としていたら、SNS のクローラー（Accept: */* で来る）にも
// テキストを返してしまい、リンクを貼っても OGP の画像と説明が出なかった。端末の道具だと分かるものだけに絞る
const TERMINAL_CLIENT = /^(curl|wget|httpie|xh|fetch)\b/i;
platform.get("/", (c) => {
  const until = Date.parse(c.env.GUEST_UNTIL ?? "");
  const open = until && Date.now() < until;
  if (TERMINAL_CLIENT.test(c.req.header("user-agent") ?? "") && !(c.req.header("accept") ?? "").includes("text/html")) {
    const guest = open ? `\n  Open to everyone until ${guestDeadline(until)} (JST). No sign-up.\n` : "";
    return c.text(`Perl Deploy: deploy Perl apps in seconds\n\n  npx perl-deploy app.psgi\n${guest}`);
  }
  const deadline = open ? guestDeadline(until) : null;
  const page = landingHtml
    .replace("<!--GUEST_PILL-->", open ? `<div class="pill"><span class="long">Open to everyone until ${deadline}</span><span class="short">Open until ${deadline}</span></div>` : "")
    .replace(
      "<!--GUEST_NOTICE-->",
      open
        ? `<div class="notice"><h2>Open to everyone until ${deadline}.</h2>
           <p>No sign-up and no token. Run the command and you have a URL. You can deploy up to <b>3 apps</b>,
           and only your machine can update or delete them.</p>
           <p>This is a limited-time experiment. <b>All guest apps are deleted after ${deadline} (JST).</b></p>
           <p>An app may also be removed earlier without notice. Once a name is free again, anyone can deploy
           a different app under it, so <b>do not expect a URL to keep showing the same app</b>.</p></div>`
        : "",
    )
    .replace("<!--COUNTER_URL-->", c.env.COUNTER_URL ?? "")
    .replace("<!--INTERNALS_NAV-->", c.env.SHOW_INTERNALS ? '\n      <a class="navlink" href="/how-it-works">How it works</a>' : "")
    .replaceAll("<!--INTERNALS_LINK-->", c.env.SHOW_INTERNALS ? ' · <a href="/how-it-works">How it works</a>' : "");
  return c.html(page);
});
// 使い方のページ
platform.get("/docs", (c) => {
  const until = Date.parse(c.env.GUEST_UNTIL ?? "");
  const deadline = until && Date.now() < until ? guestDeadline(until) : null;
  return c.html(docsPage({ deadline, internals: !!c.env.SHOW_INTERNALS }));
});
// 仕組みのページ。何の上で動いているかを明かすので、SHOW_INTERNALS（wrangler.jsonc）を立てるまでは無いものとして扱う
platform.get("/how-it-works", (c) => (c.env.SHOW_INTERNALS ? c.html(internalsPage()) : c.notFound()));
// シェアされたときのカード画像（1200x630）。元は assets/og.html をヘッドレスChromeで撮ったもの
platform.get("/og.png", () =>
  new Response(ogImage, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } }),
);
platform.notFound((c) => c.text("Not Found\n", 404));

export default {
  async fetch(request, env, ctx) {
    // アプリ宛て（サブドメインか /~name/）ならPerlへ、それ以外はプラットフォーム自身の画面とAPIへ
    const { name, url, base } = resolveApp(new URL(request.url), env.BASE_DOMAIN);
    // 公式のドメインそのもの（perl-deploy.dev/~name/）では、アプリを出さない。サブドメインへ送る。
    // 誰でも置けるページが公式サイトと同じドメインで開けると、公式のページに見せかけた偽物を作れてしまう。
    // サイト自身が使っているアプリ（トップページのカウンタ）だけは、そのまま出す
    if (name && base && url.hostname === env.BASE_DOMAIN && !isSystemName(name)) {
      return Response.redirect(`https://${name}.${env.BASE_DOMAIN}${url.pathname}${url.search}`, 307);
    }
    if (name) return handleApp(request, env, ctx, name, url, base);
    return platform.fetch(request, env, ctx);
  },
};
