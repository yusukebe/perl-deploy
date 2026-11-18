import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build, parseArgs } from "../bin/perldeploy.mjs";

test("CLI defaults to app.psgi and supports optional explicit entrypoints", () => {
  assert.deepEqual(parseArgs(["app.psgi"]), { command: "deploy", app: "app.psgi", name: undefined });
  assert.deepEqual(parseArgs(["preview"]), { command: "preview", app: "app.psgi", name: undefined });
  assert.deepEqual(parseArgs(["deploy"]), { command: "deploy", app: "app.psgi", name: undefined });
  assert.deepEqual(parseArgs(["dev", "foo.psgi"]), { command: "dev", app: "foo.psgi", name: undefined });
  assert.deepEqual(parseArgs(["deploy", "foo.psgi", "--name", "test"]), { command: "deploy", app: "foo.psgi", name: "test" });
  assert.throws(() => parseArgs(["dev", "foo.psgi", "bar.psgi"]), /Unexpected/);
});

test("build creates an isolated cf project and keeps custom files safe", () => {
  const dir = mkdtempSync(join(tmpdir(), "perl-deploy-test-"));
  try {
    writeFileSync(join(dir, "app.psgi"), `sub { [200, ['Content-Type','text/plain'], ['okay']] }`);
    const { out } = build(dir, "app.psgi", "hello-perl");
    const worker = readFileSync(join(out, "worker.mjs"), "utf8");
    assert.match(worker, /import PerlRuntime from "@sandbox-workers\/perl"/);
    assert.doesNotMatch(worker, /__PERL_PSGI_BRIDGE__/);
    assert.match(readFileSync(join(out, "cloudflare.config.ts"), "utf8"), /hello-perl/);
    assert.match(readFileSync(join(out, "wrangler.config.ts"), "utf8"), /Data/);
    assert.ok(existsSync(join(out, "package.json")));
    build(dir, "app.psgi", "hello-perl");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
