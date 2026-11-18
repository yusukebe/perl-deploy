// Perlランタイム(@sandbox-workers/perl)を、Dynamic Workerへ渡せる形にして src/generated/ に置く。
// Wasmはコンパイル済みモジュールではなく生のバイト列で渡す必要があるため、拡張子を .bin にしている。
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "node_modules", "@sandbox-workers", "perl", "dist");
const shared = join(root, "..", "runtime");
const out = join(root, "src", "generated");
mkdirSync(out, { recursive: true });

copyFileSync(join(dist, "engine.wasm"), join(out, "engine.wasm.bin"));
copyFileSync(join(dist, "stdlib.bin"), join(out, "stdlib.bin"));
copyFileSync(join(shared, "http.mjs"), join(out, "http.txt"));
copyFileSync(join(shared, "psgi-bridge.pl"), join(out, "bridge.txt"));

// 元のランタイムはリクエストのたびに標準ライブラリのzipを展開する。
// リモートでは1回650ms〜1.3秒かかるので、展開結果を使い回す。
const UNZIP = "const entries = unzipSync(new Uint8Array(archive2));";
const CACHED = "const entries = (globalThis.__perlDeployStdlib ??= unzipSync(new Uint8Array(archive2)));";
const runtime = readFileSync(join(dist, "worker.js"), "utf8");
// アプリのファイル一式を /app としてPerlから見えるようにする。
// ファイルは Dynamic Worker 側のエントリが globalThis.__perlDeployFiles に置く（パス → Uint8Array）。
// __perlDeployWritable が真なら書き込み可にし、実行後の中身を __perlDeployRoot から読めるようにする。
// 書き込みは配列をその場で書き換えるので、書き込み可のときは必ずコピーを渡す。
const MOUNT_AT = `    preopens.push(new MountedPreopenDirectory("/workspace", workspaceDir));\n`;
const MOUNT_APP = `  if (globalThis.__perlDeployFiles) {
    const writable = !!globalThis.__perlDeployWritable;
    const appRoot = new Map();
    for (const [name, data] of Object.entries(globalThis.__perlDeployFiles)) {
      const parts = name.split("/").filter(Boolean);
      if (parts.some((p) => p === "..")) throw new Error("Invalid app path");
      let current = appRoot;
      for (const part of parts.slice(0, -1)) {
        if (!current.has(part)) current.set(part, new Directory(new Map()));
        current = current.get(part).contents;
      }
      current.set(parts.at(-1), new File(writable ? data.slice() : data, { readonly: !writable }));
    }
    const appPreopen = new PreopenDirectory("/app", appRoot);
    // 元のランタイムは /workspace の印が付いたディレクトリにだけ作成・削除・改名を許す。/app にも同じ印を付ける
    if (writable) appPreopen.dir[WORKSPACE_TAG] = true;
    globalThis.__perlDeployRoot = appRoot;
    preopens.push(appPreopen);
  }
`;

// 置き換えの一覧。どれか1つでも元の文字列が見つからなければ、ランタイムの版が変わったとみなして止める。
const PATCHES = [
  // 標準ライブラリのzip(11MB→55MB)を毎回展開せず、isolateごとに1回だけにする
  [UNZIP, CACHED],
  [MOUNT_AT, MOUNT_AT + MOUNT_APP],
  // truncate() が使えるようにする（元は fd_filestat_set_size まで塞いでいる）
  [`|.*filestat_set|`, `|path_filestat_set|`],
  // 昔のCGIが普通に呼ぶ関数を、何もせず成功で返す。
  // flock は不要（書き込むアプリは Durable Object の中で1つずつ順に動く）。chmod/chown/alarm も意味を持たない
  [`    getpid: () => 1,\n`, `    getpid: () => 1,\n    flock: () => 0,\n    chown: () => 0,\n    fchown: () => 0,\n    lchown: () => 0,\n    alarm: () => 0,\n`],
  [`  imports.wasi_snapshot_preview1.path_filestat_mode = () => 63;\n`, `  imports.wasi_snapshot_preview1.path_filestat_mode = () => 63;\n  imports.wasi_snapshot_preview1.path_chmod = () => 0;\n`],
  // Wasm側が要求するOSの機能のうち未対応のものは、呼ばれた瞬間に例外で落ちる作りになっている。
  // モジュールの読み込み時に呼ばれるだけのもの（getprotobyname など）で落ちないよう、
  // 「失敗した」（プロセス・ソケット系は -1、それ以外は 0 = 見つからない）を返すようにする。
  [
    `    (imports[ns] ??= {})[name] = () => {\n      throw new Error(\`Unsupported host capability: \${ns}.\${name}\`);\n    };\n`,
    `    (imports[ns] ??= {})[name] = ns === "env"
      ? (/^(fork|exec|socketpair|bind|listen|recvfrom|sendto|setsockopt|mkfifo|mkstemp|chroot|fchdir|kill|pause|sigsuspend|set(e|re|res)?[ug]id|setgroups|setpgid|setsid|nice)/.test(name) ? () => -1 : () => 0)
      : () => {\n      throw new Error(\`Unsupported host capability: \${ns}.\${name}\`);\n    };\n`,
  ],
  // ファイルのパーミッションという概念が無く、-r / -w / -x の判定がすべて偽になってしまう。
  // Perlは実効ユーザーがrootならこれらを真と判定するので、rootとして振る舞わせる（CGIの「書き込めるか」の事前確認を通すため）
  [`    getuid: () => 1e3,\n    geteuid: () => 1e3,\n`, `    getuid: () => 0,\n    geteuid: () => 0,\n`],
  // 標準出力の上限 32KiB → 8MiB
  [`if (size > 32768 || chunks.stdout.length + chunks.stderr.length >= 200)`, `if (size > 8388608 || chunks.stdout.length + chunks.stderr.length >= 100000)`],
  // 実行結果（=HTTPレスポンス）の上限 64KiB → 16MiB
  [`.length > 65536)\n    throw new ExecutionLimitError("Result limit exceeded");`, `.length > 16777216)\n    throw new ExecutionLimitError("Result limit exceeded");`],
];
let patched = runtime;
for (const [from, to] of PATCHES) {
  if (patched.split(from).length !== 2) {
    throw new Error(`ランタイムのパッチ箇所が見つかりません。@sandbox-workers/perl の版が変わった可能性があります:\n${from}`);
  }
  patched = patched.replace(from, () => to);
}
// HTTPを介さず、上限を指定してPerlを同期実行する入口を足す
patched += `
export function __perlDeployRun(payload, limits) {
  return runWasmify(wasm, archive, perlDriver, payload, { ...perlRuntime.limits, ...limits });
}

// Perlを1つ起動して、そのまま何度もコードを評価できるようにする（アプリの読み込みを最初の1回で済ませるため）。
// evaluate は { ok: true, value } か { ok: false, error } を返す。Perlの die は ok:false で返り、Perlは使い続けられる。
// Wasm自体が落ちた場合（実行量の上限超えなど）は例外を投げるので、呼び出し側でこのインスタンスを捨てる。
export function __perlDeployBoot(limits) {
  const fuel = { ...perlRuntime.limits, ...limits }.fuel;
  const meter = budget(fuel);
  const host = createWasi(wasm, archive, meter, {});
  const instance = new WebAssembly.Instance(wasm, host.imports);
  host.wasi.initialize(instance);
  instance.exports.wasm_init();
  const handle = invoke(instance, perlDriver.initMethod, [[1, "/stdlib"]])[1];
  if (!handle) throw new Error("Interpreter initialization failed");
  return {
    evaluate(code) {
      meter.reset(fuel);
      host.resetLogs();
      return invokePerlRaw(instance, handle, code);
    },
  };
}
`;
writeFileSync(join(out, "runtime.txt"), patched);

// CGIモードのアプリに持たせるPerlモジュール（vendor/perl5 以下。CGI.pm など）を、パス → base64 のJSONにまとめる
const vendorDir = join(root, "vendor", "perl5");
const vendor = {};
const packVendor = (dir, prefix) => {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) packVendor(join(dir, item.name), name);
    else vendor[name] = readFileSync(join(dir, item.name)).toString("base64");
  }
};
packVendor(vendorDir, "");
writeFileSync(join(out, "vendor.txt"), JSON.stringify(vendor));

// Dynamic Worker は ID ごとにキャッシュされ、同じIDには必ず同じコードを渡す決まりになっている。
// ランタイムやブリッジを変えたら別のIDになるよう、中身のハッシュをIDに混ぜる。
const hash = createHash("sha256");
for (const file of [join(out, "runtime.txt"), join(out, "http.txt"), join(out, "bridge.txt"), join(out, "vendor.txt"), join(root, "src", "app-main.js.txt")]) {
  hash.update(readFileSync(file));
}
writeFileSync(join(out, "build-id.txt"), hash.digest("hex").slice(0, 12));
console.log("Perlランタイムを src/generated/ に用意しました");
