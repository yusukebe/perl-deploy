import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { requestToPsgi, psgiToResponse } from "../runtime/http.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bridge = readFileSync(resolve(root, "runtime/psgi-bridge.pl"), "utf8");

function executeLocalPsgi(app, request) {
  const runner = `use JSON::PP; my $result = eval { do {\n${bridge}\n} }; die $@ if $@; print JSON::PP->new->utf8->encode($result);`;
  const proc = spawnSync("perl", ["-e", runner], {
    env: {
      ...process.env,
      PERL_DEPLOY_APP: Buffer.from(app, "utf8").toString("base64"),
      PERL_DEPLOY_REQUEST: JSON.stringify(request),
    },
    encoding: "utf8",
  });
  if (proc.error) throw proc.error;
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout);
}

test("Perl bridge converts HTTP/PSGI environment and buffered body", async () => {
  const app = readFileSync(resolve(root, "examples/hello/app.psgi"), "utf8");
  const input = new Request("https://test.example:9443/a%20b?x=1&y=2", {
    method: "POST",
    headers: { "Content-Type": "text/plain", "X-Example": "works" },
    body: "hello!",
  });
  const psgi = await requestToPsgi(input);
  assert.equal(psgi.path, "/a b");
  assert.equal(psgi.hostname, "test.example");
  assert.equal(psgi.port, "9443");
  const raw = executeLocalPsgi(app, psgi);
  const response = psgiToResponse(raw);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Path: \/a b/);
  assert.match(await psgiToResponse(raw).text(), /Body bytes: 6/);
});

test("PSGI bridge preserves arbitrary binary request and response bytes", async () => {
  const bytes = Uint8Array.from([0, 127, 128, 255]);
  const input = new Request("https://example.com/binary", { method: "PUT", body: bytes });
  const psgi = await requestToPsgi(input);
  const app = `sub {
    my $env = shift;
    local $/;
    my $body = readline($env->{'psgi.input'});
    [201, ['Content-Type' => 'application/octet-stream'], [$body]];
  }`;
  const result = executeLocalPsgi(app, psgi);
  const response = psgiToResponse(result);
  assert.equal(response.status, 201);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("PSGI status 204 cannot have a Response body", () => {
  const response = psgiToResponse({ status: 204, headers: ["X-Test", "okay"], body_base64: "" });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("X-Test"), "okay");
});

test("PSGI adapter rejects oversized requests", async () => {
  const req = new Request("https://example.com", { method: "POST", body: new Uint8Array(128) });
  await assert.rejects(requestToPsgi(req, 64), RangeError);
});
