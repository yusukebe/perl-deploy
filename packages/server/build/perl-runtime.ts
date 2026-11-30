// Build-time patch for the Perl runtime.
//
// Perl itself comes from `@sandbox-workers/perl` (Perl 5.42 compiled to WebAssembly by goccy/perl-wasm).
// That package is made for running short code snippets: it starts a new interpreter for every call and caps
// the output at 64 KiB. A web app needs a little more, so this plugin rewrites the package while it is being
// bundled into the sandbox (src/sandbox/):
//
//   - the app's files are mounted at /app
//   - the limits on input and output are raised
//   - calls that old CGI scripts make (flock, chmod, ...) succeed instead of crashing
//   - a `bootPerl()` function is added, which starts an interpreter and keeps it for later calls
//
// The patches are plain string replacements, so the package version is pinned in package.json.
// If a patch no longer matches, the build stops here.
import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite-plus'

type Patch = { why: string; from: string; to: string }

const MOUNT_WORKSPACE = `    preopens.push(new MountedPreopenDirectory("/workspace", workspaceDir));\n`

const PATCHES: Patch[] = [
  {
    why: 'Unzip the standard library (11 MB) once per isolate, not once per interpreter',
    from: 'const entries = unzipSync(new Uint8Array(archive2));',
    to: 'const entries = (globalThis.__perlStdlib ??= unzipSync(new Uint8Array(archive2)));',
  },
  {
    why: 'Mount the files given to bootPerl() at /app',
    from: MOUNT_WORKSPACE,
    to:
      MOUNT_WORKSPACE +
      `  if (options.app) {
    const { files, writable } = options.app;
    const appRoot = new Map();
    for (const [path, data] of Object.entries(files)) {
      const parts = path.split("/").filter(Boolean);
      if (parts.includes("..")) throw new Error("Invalid app path");
      let dir = appRoot;
      for (const part of parts.slice(0, -1)) {
        if (!dir.has(part)) dir.set(part, new Directory(new Map()));
        dir = dir.get(part).contents;
      }
      // Writes change the array in place, so a writable mount gets its own copy
      dir.set(parts.at(-1), new File(writable ? data.slice() : data, { readonly: !writable }));
    }
    const preopen = new PreopenDirectory("/app", appRoot);
    // The runtime only allows create, delete and rename in directories that carry this tag
    if (writable) preopen.dir[WORKSPACE_TAG] = true;
    options.app.root = appRoot;
    preopens.push(preopen);
  }
`,
  },
  {
    why: 'Allow truncate()',
    from: '|.*filestat_set|',
    to: '|path_filestat_set|',
  },
  {
    why: 'flock, chown and alarm do nothing and succeed (apps that write files run one request at a time)',
    from: '    getpid: () => 1,\n',
    to: '    getpid: () => 1,\n    flock: () => 0,\n    chown: () => 0,\n    fchown: () => 0,\n    lchown: () => 0,\n    alarm: () => 0,\n',
  },
  {
    why: 'chmod does nothing and succeeds',
    from: '  imports.wasi_snapshot_preview1.path_filestat_mode = () => 63;\n',
    to: '  imports.wasi_snapshot_preview1.path_filestat_mode = () => 63;\n  imports.wasi_snapshot_preview1.path_chmod = () => 0;\n',
  },
  {
    why: 'OS features that are missing return "failed" instead of throwing (modules often probe them while loading)',
    from: '    (imports[ns] ??= {})[name] = () => {\n      throw new Error(`Unsupported host capability: ${ns}.${name}`);\n    };\n',
    to: `    (imports[ns] ??= {})[name] = ns === "env"
      ? (/^(fork|exec|socketpair|bind|listen|recvfrom|sendto|setsockopt|mkfifo|mkstemp|chroot|fchdir|kill|pause|sigsuspend|set(e|re|res)?[ug]id|setgroups|setpgid|setsid|nice)/.test(name) ? () => -1 : () => 0)
      : () => {\n      throw new Error(\`Unsupported host capability: \${ns}.\${name}\`);\n    };\n`,
  },
  {
    why: 'Run as root. There are no file permissions, and Perl answers -r / -w / -x with "yes" only for root',
    from: '    getuid: () => 1e3,\n    geteuid: () => 1e3,\n',
    to: '    getuid: () => 0,\n    geteuid: () => 0,\n',
  },
  {
    why: 'Limit on what Perl prints to STDOUT and STDERR: 32 KiB -> 8 MiB',
    from: 'if (size > 32768 || chunks.stdout.length + chunks.stderr.length >= 200)',
    to: 'if (size > 8388608 || chunks.stdout.length + chunks.stderr.length >= 100000)',
  },
  {
    why: 'Limit on what one call into Perl returns (the response of the app): 128 KiB -> 32 MiB',
    from: 'if (len > 131072)\n    throw new Error("Interpreter response limit exceeded");',
    to: 'if (len > 33554432)\n    throw new Error("Interpreter response limit exceeded");',
  },
]

// Added at the end of the runtime. See src/sandbox/perl-runtime.d.ts for the types.
const BOOT_PERL = `
export function bootPerl({ files, writable = false, fuel }) {
  const app = { files, writable, root: null };
  const meter = budget(fuel);
  const host = createWasi(wasm, archive, meter, {}, null, { app });
  const instance = new WebAssembly.Instance(wasm, host.imports);
  host.wasi.initialize(instance);
  instance.exports.wasm_init();
  const handle = invoke(instance, perlDriver.initMethod, [[1, "/stdlib"]])[1];
  if (!handle) throw new Error("Interpreter initialization failed");
  return {
    root: app.root,
    evaluate(code) {
      meter.reset(fuel);
      host.resetLogs();
      return invokePerlRaw(instance, handle, code);
    },
  };
}
`

const PACKAGE = 'node_modules/@sandbox-workers/perl/dist' // relative to packages/server, where `vp pack` runs

export function patchPerlRuntime(): Plugin {
  return {
    name: 'perl-deploy:patch-perl-runtime',
    // The runtime imports Perl (engine.wasm) and its standard library (stdlib.bin) as modules of the Worker.
    // The server provides both when it loads the sandbox, so they stay outside the bundle...
    resolveId(source) {
      if (/^\.\/(engine\.wasm|stdlib\.bin|app\.json)$/.test(source))
        return { id: source, external: 'absolute' }
    },
    // ...and are copied next to it. The server needs the bytes of the Wasm file, not a compiled module,
    // hence the name engine.bin
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'engine.bin',
        source: readFileSync(`${PACKAGE}/engine.wasm`),
      })
      this.emitFile({
        type: 'asset',
        fileName: 'stdlib.bin',
        source: readFileSync(`${PACKAGE}/stdlib.bin`),
      })
    },
    transform(code, id) {
      if (!id.endsWith('@sandbox-workers/perl/dist/worker.js')) return
      for (const { why, from, to } of PATCHES) {
        if (code.split(from).length !== 2) {
          throw new Error(`Cannot patch @sandbox-workers/perl (has its version changed?): ${why}`)
        }
        code = code.replace(from, () => to)
      }
      return code + BOOT_PERL
    },
  }
}
