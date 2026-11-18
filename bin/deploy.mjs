#!/usr/bin/env node
// Perl Deploy のデプロイ用CLI。アプリのファイルを親Worker(platform/)へ送るだけ。
// 既存の bin/perldeploy.mjs（アプリごとにWorkerを丸ごとデプロイする方式）とは独立している。
//
//   perl-deploy [app.psgi] [--name my-app]
//
//   送り先とトークンは ~/.config/perl-deploy/config.json に { "url": ..., "token": ... } で書く。
//   環境変数 PERL_DEPLOY_URL / PERL_DEPLOY_TOKEN があればそちらが優先。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const CONFIG_FILE = "perl-deploy.jsonc";
// 設定なしでも送るもの。templates/ と public/ は Mojolicious などの定番の置き場所
const DEFAULT_INCLUDE = ["lib", "cpanfile", "templates", "public"];
const SKIP = new Set(["node_modules", "local", "t", "xt"]);
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
// Wasm上のPerlではC拡張(XS)が動かない。ビルド済みの拡張やそのソースが混ざっていたら知らせる
const NATIVE_PATTERN = /\.(xs|so|bundle|dll|dylib)$/;

/** perl-deploy.jsonc を読む。無ければ空の設定。コメントと末尾カンマを許す。 */
function loadConfig(root) {
  const path = join(root, CONFIG_FILE);
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8")
    .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string ?? "")
    .replace(/,(\s*[}\]])/g, "$1");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${CONFIG_FILE} を読めません: ${error.message}`);
  }
}

/**
 * 送るファイルを集める（パス → base64）。
 * 送るのは、指定したファイル、決まった名前のもの（DEFAULT_INCLUDE）、それに設定の include に書いたものだけ。
 */
function collectFiles(root, entry, include = []) {
  const files = {};
  let total = 0;
  const add = (path) => {
    const data = readFileSync(path);
    total += data.byteLength;
    files[relative(root, path).split(sep).join("/")] = data.toString("base64");
  };
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith(".") || SKIP.has(item.name)) continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) walk(path);
      else if (item.isFile()) add(path);
    }
  };
  for (const target of new Set([entry, ...DEFAULT_INCLUDE, ...include])) {
    const path = resolve(root, target);
    if (relative(root, path).startsWith("..")) throw new Error(`アプリのディレクトリの外は送れません: ${target}`);
    if (!existsSync(path)) {
      if (include.includes(target)) throw new Error(`${CONFIG_FILE} の include にある ${target} が見つかりません`);
      continue;
    }
    if (statSync(path).isDirectory()) walk(path);
    else add(path);
  }
  if (total > MAX_BUNDLE_BYTES) {
    throw new Error(`合計 ${(total / 1024 / 1024).toFixed(1)}MB あり、上限の ${MAX_BUNDLE_BYTES / 1024 / 1024}MB を超えています`);
  }
  return { files, total };
}

const ACCOUNT_FILE = join(homedir(), ".config", "perl-deploy", "config.json");

/** ~/.config/perl-deploy/config.json（{ "url": ..., "token": ... }）を読む。無ければ空。 */
function loadAccount() {
  if (!existsSync(ACCOUNT_FILE)) return {};
  try {
    return JSON.parse(readFileSync(ACCOUNT_FILE, "utf8"));
  } catch (error) {
    throw new Error(`${ACCOUNT_FILE} を読めません: ${error.message}`);
  }
}

// 手元のPerlでアプリを読み込み、実際に読み込まれたモジュールの一覧(%INC)と、標準ライブラリの場所を出す
const TRACE_SCRIPT = `
use Config;
$ENV{PLACK_ENV} ||= 'deployment';
my $app = do "./$ARGV[0]";
if ($@ || !defined $app) { print STDERR $@ || $!; exit 2 }
print "core\t$_\n" for grep { defined && length } @Config{qw(privlibexp archlibexp)};
print "arch\t$_\n" for grep { defined && length } @Config{qw(sitearchexp vendorarchexp)};
print "inc\t$_\t$INC{$_}\n" for sort keys %INC;
`;

/**
 * アプリが使っているCPANモジュールを手元のPerlから集める（パス → base64）。
 * plackup で動く状態なら、同じモジュールがデプロイ先にも入る。
 * 読み込まれたモジュールの最上位の名前空間ごとに丸ごと送る（Mojolicious::Lite を使っていれば Mojolicious.pm と Mojolicious/ 以下すべて）。
 * 後から読み込まれるプラグインや、テンプレートなど .pm 以外のファイルを取りこぼさないため。
 */
function collectDependencies(root, entry, bases) {
  const include = ["-Ilib", ...bases.map((base) => `-I${base}`)];
  const result = spawnSync("perl", [...include, "-e", TRACE_SCRIPT, entry], { cwd: root, encoding: "utf8" });
  if (result.error) return { skipped: "perl コマンドが見つかりません" };
  if (result.status !== 0) return { skipped: `手元のPerlで ${entry} を読み込めませんでした:\n    ${result.stderr.trim().split("\n")[0]}` };

  const core = [];
  const arch = [];
  const loaded = [];
  for (const line of result.stdout.split("\n")) {
    const [kind, a, b] = line.split("\t");
    if (kind === "core") core.push(a);
    else if (kind === "arch") arch.push(a);
    else if (kind === "inc" && b) loaded.push([a, b]);
  }
  const under = (path, dirs) => dirs.some((dir) => path === dir || path.startsWith(dir + sep));

  const files = {};
  const modules = [];
  const native = [];
  let total = 0;
  const add = (path, name) => {
    const key = `local/lib/perl5/${name}`;
    if (key in files) return;
    const data = readFileSync(path);
    total += data.byteLength;
    files[key] = data.toString("base64");
  };
  const addTree = (dir, name) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) addTree(path, `${name}/${item.name}`);
      else if (item.isFile()) add(path, `${name}/${item.name}`);
    }
  };
  for (const [name, path] of loaded) {
    if (!isAbsolute(path) || !name.endsWith(".pm")) continue;
    // アプリ自身のファイル、標準ライブラリ、-I / -L で丸ごと送るものは対象外
    if (under(path, [root]) || under(path, core) || under(path, bases)) continue;
    const module = name.slice(0, -3).replaceAll("/", "::");
    if (under(path, arch)) {
      native.push(module); // 機種依存の場所にある = C拡張(XS)の可能性が高く、Wasmでは動かない
      continue;
    }
    modules.push(module);
    add(path, name);
    const top = name.split("/")[0].replace(/\.pm$/, "");
    const incDir = path.slice(0, -name.length);
    if (existsSync(join(incDir, `${top}.pm`))) add(join(incDir, `${top}.pm`), `${top}.pm`);
    const tree = join(incDir, top);
    if (existsSync(tree) && statSync(tree).isDirectory()) addTree(tree, top);
  }
  return { files, total, modules, native };
}

/** CGIモード用。ディレクトリを丸ごと集める（.htaccess なども含める）。 */
function collectDirectory(root) {
  const files = {};
  let total = 0;
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if ([".git", ".DS_Store", "node_modules", CONFIG_FILE].includes(item.name)) continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) walk(path);
      else if (item.isFile()) {
        const data = readFileSync(path);
        total += data.byteLength;
        files[relative(root, path).split(sep).join("/")] = data.toString("base64");
      }
    }
  };
  walk(root);
  if (total > MAX_BUNDLE_BYTES) {
    throw new Error(`合計 ${(total / 1024 / 1024).toFixed(1)}MB あり、上限の ${MAX_BUNDLE_BYTES / 1024 / 1024}MB を超えています`);
  }
  return { files, total };
}

const HELP = `Perl Deploy - PerlのアプリをCloudflare Workersで動かす

使い方:
  perl-deploy [app.psgi] [オプション]      PSGIアプリをデプロイする
  perl-deploy --cgi [ディレクトリ] [オプション]  CGIスクリプトの入ったディレクトリを丸ごとデプロイする
  perl-deploy tail [アプリ名]              リクエストとPerlのエラー・warnの出力を流し続ける

オプション:
  --name <名前>   アプリ名。URLの一部になる（省略するとディレクトリ名）
  --cgi           CGIモード。中の *.cgi をそのまま動かし、書き込んだファイルも残す
  -I <dir>        モジュール置き場を一緒に送る（plackup -I と同じ。-Ilib とも書ける。何回でも指定できる）
  -L <dir>        cpanm -L <dir> で入れたモジュール（<dir>/lib/perl5）を一緒に送る。-I <dir>/lib/perl5 と同じ
                  （アプリのディレクトリに lib/ や local/ があれば、指定しなくても送る）
  -h, --help      このヘルプを表示する
  -v, --version   バージョンを表示する

例:
  perl-deploy                      カレントディレクトリの app.psgi をデプロイ
  perl-deploy app.psgi --name blog
  perl-deploy --cgi ./bbs          bbs/ の中の CGI をデプロイ
  perl-deploy -Ilib -L local eg/app.psgi     カレントの lib/ と local/ を使って eg/app.psgi をデプロイ

PSGIアプリで送られるもの:
  指定したファイル、lib/、templates/、public/、cpanfile。
  手元の perl でアプリを読み込み、使っているCPANモジュールも自動で一緒に送る（C拡張のものは送れない）。
  手元での確認は plackup -Ilib app.psgi で。

設定ファイル perl-deploy.jsonc（アプリのディレクトリに置く。無くてもよい）:
  {
    "name": "my-app",          // アプリ名
    "include": ["data"],       // 追加で送るファイルやディレクトリ
    "persist": true,           // Perlが書き込んだファイルを残す（PSGIアプリ用。CGIは常に残る）
    "deps": false              // CPANモジュールの自動同梱をやめる
  }

送り先とトークン:
  ~/.config/perl-deploy/config.json に { "url": "...", "token": "..." } を書く。
  環境変数 PERL_DEPLOY_URL / PERL_DEPLOY_TOKEN があればそちらが優先。
`;

/**
 * モジュール置き場（-I で指定したディレクトリ、または -L で指定した先の lib/perl5）を丸ごと集める。
 * デプロイ先では /app/local/lib/perl5 にまとめて置かれ、読み込み先に入る。
 * 機種依存のディレクトリ（C拡張の置き場所）は送らない。
 */
function collectModules({ dir, base, local }) {
  const root = resolve(base);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(
      local
        ? `${dir}/lib/perl5 がありません。-L には cpanm -L で指定したディレクトリを渡します（モジュール置き場そのものなら -I ${dir}）`
        : `${dir} というディレクトリがありません`,
    );
  }
  const archname = spawnSync("perl", ["-MConfig", "-e", "print $Config{archname}"], { encoding: "utf8" }).stdout || "";
  const isArchDir = (name) => name === archname || /^(darwin|linux|x86_64|aarch64|arm64|i[3-6]86|MSWin32|amd64)[-\w.]*$/.test(name);
  const files = {};
  const native = [];
  let total = 0;
  const walk = (current, prefix) => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      if (item.name.startsWith(".")) continue;
      const path = join(current, item.name);
      const name = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (!prefix && isArchDir(item.name)) {
          findNative(path, native);
          continue;
        }
        walk(path, name);
      } else if (item.isFile() && !NATIVE_PATTERN.test(item.name)) {
        const data = readFileSync(path);
        total += data.byteLength;
        files[`local/lib/perl5/${name}`] = data.toString("base64");
      }
    }
  };
  walk(root, "");
  return { files, total, native, base: root };
}

/** 機種依存のディレクトリの中から、C拡張の本体（.bundle や .so）を持つモジュール名を拾う。 */
function findNative(dir, found) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) findNative(path, found);
    else if (/\.(bundle|so|dll|dylib)$/.test(item.name)) found.push(item.name.replace(/\.[^.]+$/, ""));
  }
}

/** 表示用のパス。カレントディレクトリの中なら相対、外ならホームを ~ にした絶対パス。 */
function displayPath(path) {
  const absolute = resolve(path);
  const rel = relative(process.cwd(), absolute);
  if (!rel.startsWith("..")) return rel || ".";
  return absolute.startsWith(homedir() + sep) ? "~" + absolute.slice(homedir().length) : absolute;
}

/**
 * -I / -L で指定されたモジュール置き場をすべて集めて files に足す。先に書いたものが優先。
 * 戻り値は、足した合計バイト数と、集めた置き場の絶対パス（依存の調査で perl -I に渡す）。
 */
function addModules(files, include) {
  let total = 0;
  const bases = [];
  for (const target of include) {
    const found = collectModules(target);
    for (const [path, body] of Object.entries(found.files)) files[path] ??= body;
    total += found.total;
    bases.push(found.base);
    console.log(`  ${displayPath(target.base)} を同梱 (${Object.keys(found.files).length}ファイル ${(found.total / 1024).toFixed(0)}KB)`);
    if (found.native.length > 0) {
      console.warn(`! C拡張(XS)のモジュールは同梱できず、デプロイ先では使えません: ${[...new Set(found.native)].slice(0, 5).join(", ")}`);
    }
  }
  return { total, bases };
}

const color = (code, text) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);

/**
 * デプロイ済みアプリへのリクエストとPerlのエラー・出力を流し続ける。
 *   perl-deploy tail [アプリ名]
 * アプリ名を省くと、カレントディレクトリの perl-deploy.jsonc の name か、ディレクトリ名を使う。
 */
async function tail({ requestedName, base, token }) {
  const name =
    requestedName ??
    loadConfig(process.cwd()).name ??
    basename(process.cwd())
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-");
  const fetchLogs = async (after) => {
    const query = after === undefined ? "" : `?after=${after}`;
    const response = await fetch(`${base}/__logs/${encodeURIComponent(name)}${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }).catch((error) => {
      throw new Error(`${base} に接続できません (${error.cause?.code ?? error.message})`);
    });
    const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
    return result.entries;
  };
  const print = (entry) => {
    const time = new Date(entry.at).toLocaleTimeString("ja-JP", { hour12: false });
    const status = entry.status >= 500 ? color(31, entry.status) : entry.status >= 400 ? color(33, entry.status) : color(32, entry.status);
    console.log(`${color(2, time)} ${entry.method} ${entry.path} ${status} ${color(2, entry.ms + "ms")}`);
    if (entry.error) console.log(color(31, entry.error.split("\n").map((line) => "    " + line).join("\n")));
    if (entry.output) console.log(color(2, entry.output.split("\n").map((line) => "    " + line).join("\n")));
  };

  let entries = await fetchLogs();
  console.log(color(2, `${name} のログを表示しています（Ctrl+C で終了）`));
  let last = 0;
  for (;;) {
    for (const entry of entries) {
      print(entry);
      last = entry.id;
    }
    await new Promise((done) => setTimeout(done, 1000));
    // 一時的な通信エラーでは止めず、次の回でやり直す
    entries = await fetchLogs(last).catch(() => []);
  }
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  if (argv.includes("--version") || argv.includes("-v")) return { version: true };
  let app;
  let name;
  let cgi = false;
  const include = [];
  if (argv[0] === "tail") return { tail: true, name: argv[1] };
  // `perl-deploy app.psgi` が基本形。`perl-deploy deploy app.psgi` と書いても同じ
  if (argv[0] === "deploy") argv = argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--name") {
      name = argv[++i];
      if (!name) throw new Error("--name には値が必要です");
    } else if (argv[i] === "--cgi") {
      cgi = true;
    } else if (/^(-I|-L|--local-lib)/.test(argv[i])) {
      // -I lib / -Ilib / -L local / -Llocal / --local-lib local / --local-lib=local のどれでもよい。何回でも書ける
      const [, flag, attached] = argv[i].match(/^(-I|-L|--local-lib)=?(.*)$/);
      const dir = attached || argv[++i];
      if (!dir) throw new Error(`${flag} にはディレクトリを指定してください`);
      // -I はモジュール置き場そのもの、-L は cpanm -L の指定先（その中の lib/perl5 がモジュール置き場）
      include.push(flag === "-I" ? { dir, base: dir } : { dir, base: join(dir, "lib", "perl5"), local: true });
    } else if (!argv[i].startsWith("-")) {
      app = argv[i];
    } else {
      throw new Error(`知らないオプションです: ${argv[i]}\n  使い方は perl-deploy --help で確認できます`);
    }
  }
  return { app: app ?? (cgi ? "." : "app.psgi"), name, cgi, include };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return void console.log(HELP);
  if (args.version) {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return void console.log(manifest.version);
  }
  const { app, name: requestedName, cgi, include } = args;
  // 送り先とトークンは、環境変数 → ~/.config/perl-deploy/config.json → 既定値 の順で決める
  const account = loadAccount();
  const base = (process.env.PERL_DEPLOY_URL ?? account.url ?? "https://perl-deploy.dev").replace(/\/+$/, "");
  const token = process.env.PERL_DEPLOY_TOKEN ?? account.token;
  if (!token) throw new Error(`トークンがありません。PERL_DEPLOY_TOKEN を設定するか、${ACCOUNT_FILE} に書いてください`);

  if (args.tail) return tail({ requestedName, base, token });
  if (cgi) return deployCgi({ app, requestedName, include, base, token, account });

  const appPath = resolve(app);
  const root = dirname(appPath);
  const entry = basename(appPath);
  if (!existsSync(appPath)) throw new Error(`${app} が見つかりません`);
  const config = loadConfig(root);
  const { files, total: appBytes } = collectFiles(root, entry, config.include);
  const native = Object.keys(files).filter((path) => NATIVE_PATTERN.test(path));
  if (native.length > 0) {
    console.warn(`! C拡張(XS)らしいファイルがあります。デプロイ先では動きません: ${native.slice(0, 3).join(", ")}`);
  }

  let total = appBytes;

  // -I / -L で指定されたモジュール置き場を丸ごと送る。
  // 指定が無くても、アプリのディレクトリに local/（cpanm -L local の置き場）があれば送る
  const targets = [...include];
  const ownLocal = join(root, "local", "lib", "perl5");
  if (existsSync(ownLocal) && !targets.some((target) => resolve(target.base) === ownLocal)) {
    targets.push({ dir: join(root, "local"), base: ownLocal, local: true });
  }
  const modules = addModules(files, targets);
  total += modules.total;

  // 手元のPerlで使われているCPANモジュールを同梱する（perl-deploy.jsonc で "deps": false にすると止められる）
  if (config.deps !== false) {
    const deps = collectDependencies(root, entry, modules.bases);
    if (deps.skipped) {
      console.warn(`! 依存モジュールを調べられなかったので、同梱していません: ${deps.skipped}`);
    } else {
      for (const [path, body] of Object.entries(deps.files)) files[path] ??= body;
      total += deps.total;
      if (deps.modules.length > 0) {
        const tops = [...new Set(deps.modules.map((module) => module.split("::")[0]))];
        console.log(`  依存モジュールを同梱: ${tops.slice(0, 8).join(", ")}${tops.length > 8 ? " ほか" : ""} (${(deps.total / 1024).toFixed(0)}KB)`);
      }
      if (deps.native.length > 0) {
        console.warn(`! C拡張(XS)のモジュールは同梱できず、デプロイ先では使えません: ${deps.native.slice(0, 5).join(", ")}`);
      }
    }
    if (total > MAX_BUNDLE_BYTES) {
      throw new Error(`依存モジュール込みで ${(total / 1024 / 1024).toFixed(1)}MB あり、上限の ${MAX_BUNDLE_BYTES / 1024 / 1024}MB を超えています`);
    }
  }
  const name =
    requestedName ??
    config.name ??
    basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-");

  await send({ base, token, account, name, entry, files, total, persist: !!config.persist, cgi: false, label: entry });
}

/**
 * CGIモード。ディレクトリを丸ごと送り、中の *.cgi をそのまま動かす。
 *   perl-deploy --cgi [ディレクトリ] [--name my-bbs]
 */
async function deployCgi({ app, requestedName, include, base, token, account }) {
  const root = resolve(app);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`${app} はディレクトリではありません`);
  const config = loadConfig(root);
  const { files, total } = collectDirectory(root);
  const scripts = Object.keys(files).filter((path) => path.endsWith(".cgi"));
  if (scripts.length === 0) throw new Error(`${app} に .cgi ファイルがありません`);
  // -I / -L で指定した場所のモジュールを足す。ディレクトリの中に local/ がある場合は、丸ごと送る中にもう入っている
  const size = total + addModules(files, include).total;
  if (size > MAX_BUNDLE_BYTES) throw new Error(`合計 ${(size / 1024 / 1024).toFixed(1)}MB あり、上限の ${MAX_BUNDLE_BYTES / 1024 / 1024}MB を超えています`);
  const name =
    requestedName ??
    config.name ??
    basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-");
  await send({ base, token, account, name, entry: "", files, total: size, persist: true, cgi: true, label: `${basename(root)}/ (CGI)` });
}

async function send({ base, token, account, name, entry, files, total, persist, cgi, label }) {
  const started = performance.now();
  const response = await fetch(`${base}/__deploy/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ entry, files, persist, cgi }),
  }).catch((error) => {
    // Nodeの fetch は接続できないと "fetch failed" としか言わないので、送り先と原因を添える
    const from = process.env.PERL_DEPLOY_URL ? "環境変数 PERL_DEPLOY_URL" : account.url ? ACCOUNT_FILE : "既定値";
    throw new Error(`${base} に接続できません (${error.cause?.code ?? error.cause?.message ?? error.message})\n  送り先は ${from} で決まっています`);
  });
  const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);

  const seconds = ((performance.now() - started) / 1000).toFixed(2);
  const count = Object.keys(files).length;
  console.log(`✔ ${label} をデプロイしました (v${result.version}, ${count}ファイル ${(total / 1024).toFixed(1)}KB, ${seconds}秒)`);
  console.log(`  ${result.url}`);
  if (result.error) {
    console.error(`\n✘ デプロイしましたが、アプリの読み込みに失敗しています:\n    ${result.error.split("\n").join("\n    ")}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`perl-deploy: ${error.message}`);
  process.exitCode = 1;
});
