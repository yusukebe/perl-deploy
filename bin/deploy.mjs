#!/usr/bin/env node
// Perl Deploy のデプロイ用CLI。アプリのファイルを親Worker(platform/)へ送るだけ。
// 既存の bin/perldeploy.mjs（アプリごとにWorkerを丸ごとデプロイする方式）とは独立している。
//
//   perl-deploy [app.psgi] [--name my-app]
//
//   送り先とトークンは ~/.config/perl-deploy/config.json に { "url": ..., "token": ... } で書く。
//   環境変数 PERL_DEPLOY_URL / PERL_DEPLOY_TOKEN があればそちらが優先。
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { inflateRawSync } from "node:zlib";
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
    throw new Error(`Cannot read ${CONFIG_FILE}: ${error.message}`);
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
    if (relative(root, path).startsWith("..")) throw new Error(`Cannot include a path outside the app directory: ${target}`);
    if (!existsSync(path)) {
      if (include.includes(target)) throw new Error(`${target}, listed in "include" of ${CONFIG_FILE}, was not found`);
      continue;
    }
    if (statSync(path).isDirectory()) walk(path);
    else add(path);
  }
  if (total > MAX_BUNDLE_BYTES) {
    throw new Error(`The app is ${(total / 1024 / 1024).toFixed(1)}MB, over the ${MAX_BUNDLE_BYTES / 1024 / 1024}MB limit`);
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
    throw new Error(`Cannot read ${ACCOUNT_FILE}: ${error.message}`);
  }
}

// 手元のPerlでアプリを読み込み、実際に読み込まれたモジュールの一覧(%INC)と、標準ライブラリの場所を出す
// トークンを持たない人（ゲスト）を見分けるための、端末ごとのID。最初に使ったときに作る。
// 自分のアプリを更新・削除できる唯一の証明なので、消すと前にデプロイしたアプリを触れなくなる
const GUEST_FILE = join(homedir(), ".config", "perl-deploy", "guest.json");

function guestId() {
  try {
    const { id } = JSON.parse(readFileSync(GUEST_FILE, "utf8"));
    if (/^[a-f0-9]{32}$/.test(id)) return id;
  } catch {
    // まだ無い
  }
  const id = randomBytes(16).toString("hex");
  mkdirSync(dirname(GUEST_FILE), { recursive: true });
  writeFileSync(GUEST_FILE, JSON.stringify({ id }, null, 2) + "\n", { mode: 0o600 });
  return id;
}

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
  if (result.error) return { skipped: "the perl command was not found" };
  if (result.status !== 0) return { skipped: `local perl could not load ${entry}:\n    ${result.stderr.trim().split("\n")[0]}` };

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
    throw new Error(`The app is ${(total / 1024 / 1024).toFixed(1)}MB, over the ${MAX_BUNDLE_BYTES / 1024 / 1024}MB limit`);
  }
  return { files, total };
}

/**
 * CGIモード用。zipファイルを展開せずに読み、中身を集める（配布されているzipをそのまま渡せるように）。
 * 中身が1つのディレクトリにまとまっていれば、その中を根とし、ディレクトリ名を top として返す。
 */
function collectZip(zipPath) {
  const zip = readFileSync(zipPath);
  // 末尾にある「中央ディレクトリの終わり」から、ファイル一覧の場所を得る
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error(`${zipPath} is not a zip file`);
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);

  const entries = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error(`${zipPath} is corrupted`);
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const packed = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const skip = zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    const local = zip.readUInt32LE(offset + 42);
    const path = zip.toString("utf8", offset + 46, offset + 46 + nameLength).replaceAll("\\", "/");
    offset += 46 + nameLength + skip;

    const parts = path.split("/");
    if (path.endsWith("/")) continue; // ディレクトリ
    if (parts.includes("..") || path.startsWith("/")) throw new Error(`${zipPath} contains an unsafe path: ${path}`);
    if (parts.some((part) => ["__MACOSX", ".DS_Store", ".git"].includes(part))) continue;
    if (flags & 1) throw new Error(`${zipPath} is encrypted`);
    if (method !== 0 && method !== 8) throw new Error(`Unsupported compression method in ${zipPath}: ${path}`);
    // 展開する前に大きさを確かめる
    total += size;
    if (total > MAX_BUNDLE_BYTES) throw new Error(`The unzipped files are over the ${MAX_BUNDLE_BYTES / 1024 / 1024}MB limit`);
    entries.push({ path, method, packed, size, local });
  }

  const tops = new Set(entries.map((entry) => entry.path.split("/")[0]));
  const top = tops.size === 1 && entries.every((entry) => entry.path.includes("/")) ? [...tops][0] : null;

  const files = {};
  for (const entry of entries) {
    const start = entry.local + 30 + zip.readUInt16LE(entry.local + 26) + zip.readUInt16LE(entry.local + 28);
    const raw = zip.subarray(start, start + entry.packed);
    const data = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: entry.size || 1 });
    files[top ? entry.path.slice(top.length + 1) : entry.path] = data.toString("base64");
  }
  return { files, total, top };
}

const HELP = `Perl Deploy - deploy Perl apps in seconds

Usage:
  perl-deploy [app.psgi] [options]       Deploy a PSGI app
  perl-deploy --cgi [directory] [options]  Deploy a directory of CGI scripts as it is
  perl-deploy <file.zip> [options]       Deploy a zip of CGI scripts without unzipping it (--cgi is implied)
  perl-deploy tail [name]                Stream requests, Perl errors and warn output
  perl-deploy list [--all]               List your deployed apps
  perl-deploy delete [name]... [-y]      Delete apps, including the files they wrote (-y skips the prompt)
                                         Without a name, pick the apps from a list (delete --all to pick from everyone's)

Options:
  -n, --name <name>  App name, which becomes part of the URL (default: the directory name)
  --cgi           CGI mode. Runs the *.cgi files as they are and keeps the files they write
  -o, --open      Open the app in the browser after deploying
                  (in a terminal, you can also press b after the deploy finishes)
  -I <dir>        Bundle a module directory (same as plackup -I; -Ilib also works; repeatable)
  -L <dir>        Bundle modules installed with cpanm -L <dir> (<dir>/lib/perl5). Same as -I <dir>/lib/perl5
                  (lib/ and local/ in the app directory are bundled without asking)
  -a, --all       With list or delete: include everyone's apps, not only yours (admins only: needs a deploy token)
  -h, --help      Show this help
  -v, --version   Show the version

Examples:
  perl-deploy                      Deploy app.psgi in the current directory
  perl-deploy app.psgi --name blog
  perl-deploy --cgi ./bbs          Deploy the CGI scripts in bbs/
  perl-deploy ~/Downloads/bbs.zip  Deploy a downloaded zip as it is
  perl-deploy bbs.zip -n my-bbs    Deploy it under another name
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

Account:
  No setup is needed. Without a token you deploy as a guest: up to 3 apps, which only this machine can update or delete.
  If you have a token, write { "token": "..." } to ~/.config/perl-deploy/config.json or set PERL_DEPLOY_TOKEN.
  PERL_DEPLOY_URL (or "url" in the same file) changes where apps are deployed.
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
        ? `${dir}/lib/perl5 does not exist. -L takes the directory you gave to cpanm -L (to add a module directory itself, use -I ${dir})`
        : `No such directory: ${dir}`,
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
    console.log(`  Bundled ${displayPath(target.base)} (${Object.keys(found.files).length} files ${(found.total / 1024).toFixed(0)}KB)`);
    if (found.native.length > 0) {
      console.warn(`! XS modules cannot be bundled and will not work once deployed: ${[...new Set(found.native)].slice(0, 5).join(", ")}`);
    }
  }
  return { total, bases };
}

const color = (code, text) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);

const version = () => JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/**
 * コマンドの出力の頭に出す、ひと目で Perl Deploy と分かる見出し（ラクダ、名前、版、ドメイン）。
 * 出すのは端末に向かっているときだけ。パイプやファイルに流すときは、中身だけにする。
 */
let bannerShown = false;
function banner() {
  if (!process.stdout.isTTY || bannerShown) return;
  bannerShown = true;
  // 色は perl-deploy.dev のサイトと同じ、砂色と水色。「🐪 Deployed!」と同じく、2文字下げて前後を1行あける
  console.log(`\n  🐪 ${color("1;38;5;223", "Perl Deploy")}  ${color(2, `v${version()} ·`)} ${color("38;5;80", "perl-deploy.dev")}\n`);
}
// 成否の印。✔ や ✘（装飾記号の一群）は、端末のフォントによっては「4」などの別の字に化けるので使わない
const OK = color(32, "√");
const NG = color(31, "×");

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
    const response = await fetchRetry(`${base}/__logs/${encodeURIComponent(name)}${query}`, {
      headers: { authorization: token },
    }).catch((error) => {
      throw new Error(`Cannot connect to ${base} (${error.cause?.code ?? error.message})`);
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
  console.log(color(2, `Tailing logs of ${name} (Ctrl+C to quit)`));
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

// 遅い回線（会場のWi-Fiやテザリング）でつながらないことへの備え。
// Node は IPv4 と IPv6 を順に試すが、1つの試行を 250ms で打ち切る。往復に 100ms を超える回線だとそれに間に合わず、
// どのアドレスにもつながらないまま時間切れになることがある。打ち切りまでの時間を延ばしておく
setDefaultAutoSelectFamilyAttemptTimeout?.(2500);

// つなぐところで失敗したら、少し待ってやり直す（3回まで）。サーバーに届く前の失敗なので、やり直しても二重にはならない
const RETRY_CODES = new Set(["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN"]);
async function fetchRetry(url, init, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (attempt >= tries || !RETRY_CODES.has(error.cause?.code)) throw error;
      await new Promise((done) => setTimeout(done, 400 * attempt));
    }
  }
}

/** 一覧・削除用のAPIを呼ぶ。 */
async function api(method, url, token) {
  const response = await fetchRetry(url, { method, headers: { authorization: token } }).catch((error) => {
    throw new Error(`Cannot connect to ${new URL(url).origin} (${error.cause?.code ?? error.message})`);
  });
  const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
}

/** どれくらい前かを短く表す（3m, 5h, 12d）。 */
function ago(ms) {
  if (!ms) return "-";
  const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 48) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 60 / 24)}d ago`;
}

/** perl-deploy list: デプロイ済みのアプリを、新しくデプロイした順に並べる。 */
async function list({ base, token, all = false }) {
  const { apps: every } = await api("GET", `${base}/__apps`, token);
  // ふだんは自分のアプリだけ。--all で、サイト自身が使っているもの（トップページのカウンタなど）も出す。
  // トークンで名乗っている管理者には、サーバーがゲストのアプリも返してくるので、それも --all のときだけ出す
  // （ゲストには自分のものしか返ってこないので、guest の印では絞らない）
  const admin = token.startsWith("Bearer ");
  const apps = all ? every : every.filter((app) => !app.protected && !(admin && app.guest));
  banner();
  if (apps.length === 0) return void console.log("No apps deployed yet");
  apps.sort((a, b) => (b.deployedAt ?? 0) - (a.deployedAt ?? 0));
  const rows = apps.map((app) => [app.name, `v${app.version}`, ago(app.deployedAt), ago(app.lastAccessAt), String(app.hits), app.url]);
  const head = ["NAME", "VER", "DEPLOYED", "LAST HIT", "HITS", "URL"];
  const widths = head.map((title, i) => Math.max(title.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i]))).join("  ");
  console.log(color(2, line(head)));
  rows.forEach((row, i) => console.log(line(row) + (apps[i].guest ? color(2, "  (guest)") : "") + (apps[i].protected ? color(2, "  (protected)") : "") + (apps[i].failing ? color(31, "  (failing)") : "")));
  console.log(color(2, `\n${apps.length} ${apps.length === 1 ? "app" : "apps"}. Delete with: perl-deploy delete`));
}

/** perl-deploy delete <name>...: アプリを消す。書き込まれたデータも消えて戻せないので、確かめてから消す。 */
async function remove({ names, yes, force = false, base, token }) {
  if (!yes) {
    if (!process.stdin.isTTY) throw new Error("Refusing to delete without confirmation. Pass -y to skip the prompt");
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((done) => readline.question(`Delete ${names.join(", ")}? Files and data cannot be restored. [y/N] `, done));
    readline.close();
    if (!/^y(es)?$/i.test(answer.trim())) return void console.log("Cancelled");
  }
  for (const name of names) {
    try {
      await api("DELETE", `${base}/__apps/${encodeURIComponent(name)}${force ? "?force=1" : ""}`, token);
      forgetOrigin(`${base} ${name}`);
      console.log(`${OK} Deleted ${name}`);
    } catch (error) {
      console.error(`${NG} ${name}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

/**
 * perl-deploy delete（名前なし）: 一覧から、消すアプリを選ぶ。
 * ↑↓ で動き、スペースで印を付け（a で全部）、Enter で決める。q か Esc でやめる。
 * 戻り値は選んだ名前の配列。やめたときは null。
 */
async function pickApps({ base, token, all = false }) {
  const out = process.stdout;
  if (!process.stdin.isTTY || !out.isTTY) throw new Error("delete requires an app name\n  Run perl-deploy list to see your apps");
  // サイト自身が使っているアプリは消す対象にしないので、一覧にも出さない。
  // list と同じく、管理者に返ってくるゲストのアプリは --all のときだけ出す（うっかり他人のものを選ばないように）
  const admin = token.startsWith("Bearer ");
  const apps = (await api("GET", `${base}/__apps`, token)).apps.filter((app) => !app.protected && (all || !(admin && app.guest)));
  banner();
  if (apps.length === 0) {
    console.log("No apps deployed yet");
    return null;
  }
  apps.sort((a, b) => (b.deployedAt ?? 0) - (a.deployedAt ?? 0));
  const cells = apps.map((app) => [app.name, `v${app.version}`, ago(app.deployedAt), `${app.hits} hits`]);
  const widths = [0, 1, 2].map((i) => Math.max(...cells.map((row) => row[i].length)));
  const rows = cells.map(
    (row, i) => `${row[0].padEnd(widths[0])}  ` + color(2, `${row[1].padEnd(widths[1])}  ${row[2].padEnd(widths[2])}  ${row[3]}${apps[i].guest ? "  (guest)" : ""}${apps[i].protected ? "  (protected)" : ""}`),
  );

  const picked = new Set();
  const height = Math.max(3, Math.min(apps.length, (out.rows || 24) - 4)); // 画面に収まらないぶんは送って見せる
  let cursor = 0;
  let top = 0;
  let drawn = 0;
  const draw = () => {
    if (cursor < top) top = cursor;
    if (cursor >= top + height) top = cursor - height + 1;
    const lines = [color(1, "Select apps to delete")];
    for (let i = top; i < Math.min(apps.length, top + height); i++) {
      // 守られているアプリ（サイト自身が使っているもの）は選べない
      const mark = apps[i].protected ? color(2, "-") : picked.has(i) ? color(31, "◉") : color(2, "◯");
      lines.push(`${i === cursor ? color(36, ">") : " "} ${mark} ${rows[i]}`);
    }
    const range = apps.length > height ? ` · ${top + 1}-${top + height} of ${apps.length}` : "";
    lines.push(color(2, `  ${picked.size} selected${range} · space: select · a: all · enter: delete · q: cancel`));
    if (drawn) out.write(`\x1b[${drawn}A`);
    out.write(lines.map((line) => `\r\x1b[2K${line}\n`).join(""));
    drawn = lines.length;
  };

  process.stdin.setRawMode(true);
  process.stdin.resume();
  out.write("\x1b[?25l"); // 選んでいる間はカーソルを隠す
  const chosen = await new Promise((done) => {
    const onKey = (data) => {
      const key = data.toString();
      if (key === "\x1b[A" || key === "k") cursor = (cursor - 1 + apps.length) % apps.length;
      else if (key === "\x1b[B" || key === "j") cursor = (cursor + 1) % apps.length;
      else if (key === " ") {
        if (!apps[cursor].protected) picked.has(cursor) ? picked.delete(cursor) : picked.add(cursor);
      } else if (key === "a") {
        const all = apps.map((_, i) => i).filter((i) => !apps[i].protected);
        picked.size === all.length ? picked.clear() : all.forEach((i) => picked.add(i));
      }
      else if (key === "\r" || key === "\n") return finish([...picked].sort((a, b) => a - b).map((i) => apps[i].name));
      else if (key === "q" || key === "\x1b" || key === "\x03") return finish(null);
      draw();
    };
    const finish = (value) => {
      process.stdin.off("data", onKey);
      done(value);
    };
    process.stdin.on("data", onKey);
    draw();
  });
  process.stdin.setRawMode(false);
  process.stdin.pause();
  out.write(`\x1b[${drawn}A\x1b[J\x1b[?25h`); // 一覧を消して、カーソルを戻す
  return chosen;
}

/** perl-deploy delete --all-guests: ゲストのアプリをまとめて消す（開放期間が終わったあとの後片付け。管理者だけ）。 */
async function purgeGuests({ yes, base, token }) {
  const { apps } = await api("GET", `${base}/__apps`, token);
  const guests = apps.filter((app) => app.guest);
  if (guests.length === 0) return void console.log("No guest apps");
  if (!yes) {
    if (!process.stdin.isTTY) throw new Error("Refusing to delete without confirmation. Pass -y to skip the prompt");
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((done) => readline.question(`Delete all ${guests.length} guest apps? This cannot be undone. [y/N] `, done));
    readline.close();
    if (!/^y(es)?$/i.test(answer.trim())) return void console.log("Cancelled");
  }
  const { deleted } = await api("DELETE", `${base}/__guests`, token);
  console.log(`${OK} Deleted ${deleted.length} guest apps`);
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  if (argv.includes("--version") || argv.includes("-v")) return { version: true };
  let app;
  let name;
  let cgi = false;
  let open = false;
  const include = [];
  if (argv[0] === "tail") return { tail: true, name: argv[1] };
  if (argv[0] === "list" || argv[0] === "ls") return { list: true, all: argv.includes("--all") || argv.includes("-a") };
  if ((argv[0] === "delete" || argv[0] === "rm") && argv.includes("--all-guests")) {
    return { purge: true, yes: argv.includes("-y") || argv.includes("--yes") };
  }
  if (argv[0] === "delete" || argv[0] === "rm") {
    const names = argv.slice(1).filter((arg) => !arg.startsWith("-"));
    return { remove: true, names, all: argv.includes("--all") || argv.includes("-a"), yes: argv.includes("-y") || argv.includes("--yes"), force: argv.includes("--force") };
  }
  // `perl-deploy app.psgi` が基本形。`perl-deploy deploy app.psgi` と書いても同じ
  if (argv[0] === "deploy") argv = argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    if (/^(--name|-n)(=|$)/.test(argv[i])) {
      // --name blog / --name=blog / -n blog のどれでもよい
      name = argv[i].includes("=") ? argv[i].slice(argv[i].indexOf("=") + 1) : argv[++i];
      if (!name) throw new Error("--name requires a value");
    } else if (argv[i] === "--cgi") {
      cgi = true;
    } else if (argv[i] === "--open" || argv[i] === "-o") {
      open = true;
    } else if (/^(-I|-L|--local-lib)/.test(argv[i])) {
      // -I lib / -Ilib / -L local / -Llocal / --local-lib local / --local-lib=local のどれでもよい。何回でも書ける
      const [, flag, attached] = argv[i].match(/^(-I|-L|--local-lib)=?(.*)$/);
      const dir = attached || argv[++i];
      if (!dir) throw new Error(`${flag} requires a directory`);
      // -I はモジュール置き場そのもの、-L は cpanm -L の指定先（その中の lib/perl5 がモジュール置き場）
      include.push(flag === "-I" ? { dir, base: dir } : { dir, base: join(dir, "lib", "perl5"), local: true });
    } else if (!argv[i].startsWith("-")) {
      app = argv[i];
    } else {
      throw new Error(`Unknown option: ${argv[i]}\n  Run perl-deploy --help for usage`);
    }
  }
  return { app: app ?? (cgi ? "." : "app.psgi"), name, cgi, include, open };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return banner(), void console.log(HELP);
  if (args.version) return void console.log(version());
  const { app, name: requestedName, cgi, include, open } = args;
  // 送り先とトークンは、環境変数 → ~/.config/perl-deploy/config.json → 既定値 の順で決める
  const account = loadAccount();
  const base = (process.env.PERL_DEPLOY_URL ?? account.url ?? "https://perl-deploy.dev").replace(/\/+$/, "");
  // トークンがあればそれを、無ければゲストとして（端末ごとのIDで）名乗る。以降 token は認証ヘッダの値そのもの
  const secret = process.env.PERL_DEPLOY_TOKEN ?? account.token;
  const token = secret ? `Bearer ${secret}` : `Guest ${guestId()}`;

  if (args.tail) return tail({ requestedName, base, token });
  if (args.list) return list({ base, token, all: args.all });
  if (args.remove) {
    if (args.names.length > 0) return remove({ names: args.names, yes: args.yes, force: args.force, base, token });
    // 名前が無ければ一覧から選ぶ。選んだあとも、消す前に必ず確かめる
    const names = await pickApps({ base, token, all: args.all });
    if (!names) return void console.log("Cancelled");
    if (names.length === 0) return void console.log("Nothing selected");
    return remove({ names, yes: false, base, token });
  }
  if (args.purge) return purgeGuests({ yes: args.yes, base, token });
  // zipファイルはPSGIアプリではありえないので、--cgi を付け忘れてもCGIモードで扱う
  if (cgi || /\.zip$/i.test(app)) return deployCgi({ app, requestedName, include, base, token, account, open });

  const appPath = resolve(app);
  const root = dirname(appPath);
  const entry = basename(appPath);
  if (!existsSync(appPath)) throw Object.assign(new Error(`${app} was not found`), { hint: USAGE_HINT });
  const config = loadConfig(root);
  const { files, total: appBytes } = collectFiles(root, entry, config.include);
  const native = Object.keys(files).filter((path) => NATIVE_PATTERN.test(path));
  if (native.length > 0) {
    console.warn(`! Found files that look like XS modules. They will not work once deployed: ${native.slice(0, 3).join(", ")}`);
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
      console.warn(`! Dependencies were not bundled because they could not be detected: ${deps.skipped}`);
    } else {
      for (const [path, body] of Object.entries(deps.files)) files[path] ??= body;
      total += deps.total;
      if (deps.modules.length > 0) {
        const tops = [...new Set(deps.modules.map((module) => module.split("::")[0]))];
        console.log(`  Bundled dependencies: ${tops.slice(0, 8).join(", ")}${tops.length > 8 ? ", ..." : ""} (${(deps.total / 1024).toFixed(0)}KB)`);
      }
      if (deps.native.length > 0) {
        console.warn(`! XS modules cannot be bundled and will not work once deployed: ${deps.native.slice(0, 5).join(", ")}`);
      }
    }
    if (total > MAX_BUNDLE_BYTES) {
      throw new Error(`The app with its dependencies is ${(total / 1024 / 1024).toFixed(1)}MB, over the ${MAX_BUNDLE_BYTES / 1024 / 1024}MB limit`);
    }
  }
  const name =
    requestedName ??
    config.name ??
    basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-");

  await send({ base, token, account, name, source: appPath, entry, files, total, persist: !!config.persist, cgi: false, label: entry, open });
}

/**
 * CGIモード。ディレクトリを丸ごと送り、中の *.cgi をそのまま動かす。
 *   perl-deploy --cgi [ディレクトリ | zipファイル] [--name my-bbs]
 */
async function deployCgi({ app, requestedName, include, base, token, account, open }) {
  const root = resolve(app);
  if (!existsSync(root)) throw new Error(`${app} was not found`);
  const zipped = statSync(root).isFile() && /\.zip$/i.test(root);
  if (!zipped && !statSync(root).isDirectory()) throw new Error(`${app} is neither a directory nor a zip file`);
  const config = zipped ? {} : loadConfig(root);
  const collected = zipped ? collectZip(root) : collectDirectory(root);
  const { files, total } = collected;
  // 名前の元。zipなら中のディレクトリ名、無ければzipのファイル名
  const source = zipped ? (collected.top ?? basename(root).replace(/\.zip$/i, "")) : basename(root);
  const scripts = Object.keys(files).filter((path) => path.endsWith(".cgi"));
  if (scripts.length === 0) throw new Error(`No .cgi files in ${app}`);
  // -I / -L で指定した場所のモジュールを足す。ディレクトリの中に local/ がある場合は、丸ごと送る中にもう入っている
  const size = total + addModules(files, include).total;
  if (size > MAX_BUNDLE_BYTES) throw new Error(`The app is ${(size / 1024 / 1024).toFixed(1)}MB, over the ${MAX_BUNDLE_BYTES / 1024 / 1024}MB limit`);
  const name =
    requestedName ??
    config.name ??
    source.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const label = zipped ? `${basename(root)} (CGI)` : `${source}/ (CGI)`;
  await send({ base, token, account, name, source: root, entry: "", files, total: size, persist: true, cgi: true, label, pages: cgiPages(files, source), open });
}

/**
 * CGIモードで、ブラウザで開く先の候補を返す（最初の1つが本命）。
 * 実行できるのは「#!」で始まる .cgi だけ。設定ファイルやデータ置き場の .cgi は除く。
 */
function cgiPages(files, source) {
  const text = (path) => Buffer.from(files[path], "base64").toString("latin1");
  const denied = (path) => {
    const dirs = path.split("/").slice(0, -1);
    return dirs.some((_, i) => {
      const htaccess = files[[...dirs.slice(0, i + 1), ".htaccess"].join("/")];
      return htaccess && /deny\s+from\s+all/i.test(text(htaccess));
    });
  };
  const scripts = Object.keys(files)
    .filter((path) => path.endsWith(".cgi") && text(path).startsWith("#!") && !denied(path))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  // 本命: ディレクトリと同じ名前のもの（bbs/bbs.cgi）、無ければ index.cgi。管理用・設置確認用は後ろへ
  const rank = (path) => {
    const stem = basename(path, ".cgi");
    if (stem === source) return 0;
    if (stem === "index") return 1;
    if (/^(admin|check)/.test(stem)) return 3;
    return 2;
  };
  return scripts.map((path, i) => ({ path, i })).sort((a, b) => rank(a.path) - rank(b.path) || a.i - b.i).map((item) => item.path);
}

/** 送っている間、端末に進行中の印を出す。止める関数を返す。端末でなければ何も出さない。 */
function spinner(text) {
  if (!process.stdout.isTTY) return () => {};
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  const draw = () => process.stdout.write(`\r\x1b[2K  ${color(36, frames[i++ % frames.length])} ${text} ${color(2, "...")}`);
  draw();
  const timer = setInterval(draw, 80);
  return () => {
    clearInterval(timer);
    process.stdout.write("\r\x1b[2K");
  };
}

/** 送ったファイルの一覧。直下のファイルは1つずつ、サブディレクトリは件数にまとめる。実行できるCGIには印を付ける。 */
/**
 * CGIアプリの「入口のページ」になる index.html（か index.htm）。あれば、デプロイ後に開くのは / にする。
 * 昔のレンタルサーバーと同じ決まりで、配布物の作者が最初に見せたいページはたいていこれ
 * （入室フォームや、カウンタの見本など。*.cgi を直接開くと、引数が無くてエラーになるものもある）。
 * ディレクトリの中身を隠すためだけに置かれた空っぽのものは、入口として扱わない。
 */
function cgiIndex(files) {
  for (const path of ["index.html", "index.htm"]) {
    if (!files[path]) continue;
    const html = Buffer.from(files[path], "base64").toString("latin1");
    const hasContent = /(?:href|src|action)\s*=/i.test(html) || html.replace(/<[^>]*>/g, "").trim().length > 0;
    if (hasContent) return path;
  }
  return null;
}

function listing(files, pages) {
  const dirs = new Map();
  const top = [];
  for (const path of Object.keys(files).sort()) {
    const slash = path.indexOf("/");
    if (slash < 0) top.push(path);
    else dirs.set(path.slice(0, slash), (dirs.get(path.slice(0, slash)) ?? 0) + 1);
  }
  const index = cgiIndex(files);
  const line = (path) => {
    if (pages.includes(path)) return `     ${color("1;32", path)} ${color(2, "← executable")}`;
    if (path === index) return `     ${color("1;36", path)} ${color(2, "← top page")}`;
    return `     ${path}`;
  };
  return [
    ...top.map(line),
    ...[...dirs].map(([dir, count]) => color(2, `     ${dir}/ (${count} files)`)),
  ];
}

// どの名前をどこからデプロイしたかの控え（この端末の分だけ）。
// 同じ場所から同じ名前へのデプロイは「更新」とみなし、それ以外で名前がぶつかったら確かめる
const ORIGINS_FILE = join(homedir(), ".config", "perl-deploy", "apps.json");

function loadOrigins() {
  try {
    return JSON.parse(readFileSync(ORIGINS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveOrigin(key, source) {
  try {
    mkdirSync(dirname(ORIGINS_FILE), { recursive: true });
    writeFileSync(ORIGINS_FILE, JSON.stringify({ ...loadOrigins(), [key]: source }, null, 2) + "\n");
  } catch {
    // 控えが書けなくてもデプロイは成功している。次回に確認が1回増えるだけ
  }
}

/** 消したアプリの控えを捨てる（同じ名前を誰かが取り直したときに、黙って上書きしないように）。 */
function forgetOrigin(key) {
  const origins = loadOrigins();
  if (!(key in origins)) return;
  delete origins[key];
  try {
    writeFileSync(ORIGINS_FILE, JSON.stringify(origins, null, 2) + "\n");
  } catch {
    // 捨てられなくても害は小さい
  }
}

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * 名前がすでに使われていて、それがこの場所からデプロイしたものでなければ、別の名前を聞く。
 * 何も入れずにEnterなら上書きする。端末で直接動かしているときだけ聞く（スクリプトやCIでは今までどおり上書き）。
 */
async function chooseName({ name, source, base, token }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI) return name;
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (text) => new Promise((done) => readline.question(text, done));
  try {
    for (;;) {
      let overwritable = false;
      if (!NAME_PATTERN.test(name)) {
        console.log(`  ${color("1;33", "!")} ${color(1, name)} cannot be used ${color(2, "(a-z, 0-9 and -, starting with a letter, up to 40)")}`);
      } else {
        if (loadOrigins()[`${base} ${name}`] === source) return name;
        const existing = await api("GET", `${base}/__apps/${encodeURIComponent(name)}`, token).catch(() => null);
        if (!existing) return name;
        console.log(`  ${color("1;33", "!")} ${color(1, name)} is already taken ${color(2, `(v${existing.version}, deployed ${ago(existing.deployedAt)})`)}`);
        overwritable = existing.mine !== false; // 他人のアプリは上書きできない
      }
      const answer = (await ask(`  ${color("1;36", "?")} Another name ${color(2, overwritable && NAME_PATTERN.test(name) ? "(Enter to overwrite)" : "")}: `)).trim();
      if (!answer && overwritable && NAME_PATTERN.test(name)) return name;
      if (answer) name = answer;
    }
  } finally {
    readline.close();
  }
}

async function send({ base, token, account, name, source, entry, files, total, persist, cgi, label, pages = [], open = false }) {
  name = await chooseName({ name, source, base, token });
  const started = performance.now();
  const stopSpinner = spinner(`Deploying ${name}`);
  // 守られているアプリ（サイト自身が使っているもの）を更新するときだけ PERL_DEPLOY_FORCE=1 を付ける
  const force = process.env.PERL_DEPLOY_FORCE === "1" ? "?force=1" : "";
  const response = await fetchRetry(`${base}/__deploy/${encodeURIComponent(name)}${force}`, {
    method: "PUT",
    headers: { authorization: token, "content-type": "application/json" },
    body: JSON.stringify({ entry, files, persist, cgi }),
  }).catch((error) => {
    stopSpinner();
    // Nodeの fetch は接続できないと "fetch failed" としか言わないので、送り先と原因を添える
    const from = process.env.PERL_DEPLOY_URL ? "the PERL_DEPLOY_URL environment variable" : account.url ? ACCOUNT_FILE : "the default";
    throw new Error(`Cannot connect to ${base} (${error.cause?.code ?? error.cause?.message ?? error.message})\n  The URL comes from ${from}`);
  });
  const result = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  stopSpinner();
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);

  saveOrigin(`${base} ${name}`, source);
  const seconds = ((performance.now() - started) / 1000).toFixed(2);
  const count = Object.keys(files).length;
  // CGIで開くのは、入口の index.html があれば /、無ければ本命の *.cgi
  const url = result.url + (cgi && !cgiIndex(files) ? (pages[0] ?? "") : "");
  // 結果は「何を・どれだけ・何秒で・どこに」。速さとURLがいちばん目立つようにする
  console.log("");
  console.log(`  🐪 ${color("1;32", "Deployed!")}  ${color(1, name)} ${color(2, `v${result.version}`)}`);
  console.log(`     ${color(2, `${label} · ${count} ${count === 1 ? "file" : "files"} · ${(total / 1024).toFixed(1)}KB · in`)} ${color("1;33", `${seconds}s`)}`);
  // CGIはどのファイルを開けばいいか分かりにくいので、送ったファイルの一覧も出す
  if (cgi) console.log(["", ...listing(files, pages)].join("\n"));
  console.log("");
  console.log(`  ${color("1;36", "➜")}  ${color("1;4;36", url)}`);
  console.log("");
  if (result.notice) console.log(`  ${color(2, result.notice)}\n`);
  if (result.error) {
    console.error(`  ${color("1;31", "× Deployed, but the app failed to load:")}\n    ${result.error.split("\n").join("\n    ")}`);
    process.exitCode = 1;
    return;
  }
  if (open) openBrowser(url);
  else await offerBrowser(url);
}

/** URLをブラウザで開く。環境変数 BROWSER があればそのコマンドを使う。 */
function openBrowser(url) {
  const [command, ...args] = process.env.BROWSER
    ? [process.env.BROWSER]
    : process.platform === "darwin"
      ? ["open"]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", ""]
        : ["xdg-open"];
  const child = spawn(command, [...args, url], { stdio: "ignore", detached: true });
  child.on("error", (error) => console.error(`perl-deploy: could not open the browser (${error.message})`));
  child.unref();
}

/**
 * デプロイ後に「b でブラウザを開く」と案内し、キーを1つ待つ。b 以外のキーなら何もせず終わる。
 * 端末で直接動かしているときだけ。スクリプトやCIから呼ばれたときは待たない。
 */
async function offerBrowser(url) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI) return;
  const hint = color(2, "  [b] open in browser  [any other key] exit");
  process.stdout.write(hint);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  const key = await new Promise((done) => process.stdin.once("data", (data) => done(data.toString())));
  process.stdin.setRawMode(false);
  process.stdin.pause();
  // 案内の行を消して、端末に余計な行を残さない
  process.stdout.write("\r\x1b[2K");
  // 日本語入力がオンのままだと、b は全角の「ｂ」で届く。それも b として扱う
  if (/^[bBｂＢ]/.test(key)) openBrowser(url);
}

// デプロイするものが見つからなかったときに、エラーの下に出す手引き
const USAGE_HINT = `  ${color(2, "Usage:")}
    perl-deploy app.psgi   ${color(2, "Deploy a PSGI app")}
    perl-deploy --cgi      ${color(2, "Deploy the CGI scripts in this directory")}
    perl-deploy bbs.zip    ${color(2, "Deploy a zip of CGI scripts")}
    perl-deploy --help     ${color(2, "Show all commands and options")}`;

main().catch((error) => {
  // 端末では見出しを付けて赤い × で、パイプやCIでは「perl-deploy: 〜」の1行で出す
  if (process.stdout.isTTY && process.stderr.isTTY) {
    banner();
    console.error(`  ${NG} ${error.message}`);
    if (error.hint) console.error(`\n${error.hint}`);
  } else console.error(`perl-deploy: ${error.message}`);
  process.exitCode = 1;
});
