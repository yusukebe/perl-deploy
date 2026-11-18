import PerlRuntime from "@sandbox-workers/perl";
import { requestToPsgi, psgiToResponse } from "./http.mjs";

// The CLI replaces these placeholders with JSON-quoted strings.
const APP_BASE64 = __PERL_APP_BASE64__;
const PSGI_BRIDGE = __PERL_PSGI_BRIDGE__;
const MAX_EXECUTION_BYTES = 96 * 1024;

export default class PsgiWorker extends PerlRuntime {
  async fetch(request) {
    try {
      const psgi = await requestToPsgi(request);
      const payload = JSON.stringify({
        code: PSGI_BRIDGE,
        envVars: {
          PERL_DEPLOY_APP: APP_BASE64,
          PERL_DEPLOY_REQUEST: JSON.stringify(psgi),
        },
      });
      if (new TextEncoder().encode(payload).byteLength > MAX_EXECUTION_BYTES) {
        return new Response("PSGI app and request exceed the Perl/Wasm execution limit", { status: 413 });
      }
      // Call the underlying interpreter's fetch handler in the same Worker.
      // This is internal dispatch, not a network fetch or a second Worker.
      const runtimeRequest = new Request("https://perl-runtime.invalid/execute", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      });
      const runtimeResponse = await super.fetch(runtimeRequest);
      if (!runtimeResponse.ok) {
        console.error("Perl runtime HTTP error:", await runtimeResponse.text());
        return new Response("Perl runtime unavailable", { status: 502 });
      }
      const output = await runtimeResponse.json();
      if (output.error) {
        console.error("PSGI app failed:", output.error.message);
        return new Response("Internal Server Error", { status: 500 });
      }
      return psgiToResponse(output.results?.[0]?.json);
    } catch (error) {
      if (error instanceof RangeError) return new Response(error.message, { status: 413 });
      console.error("Perl deploy error:", error);
      return new Response("Internal Server Error", { status: 500 });
    }
  }
}
