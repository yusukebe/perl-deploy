// Shared by the generated Worker and Node tests. No Node-specific APIs.
export function toBase64(data) {
  let binary = "";
  for (let i = 0; i < data.length; i += 8192) {
    binary += String.fromCharCode(...data.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function fromBase64(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function requestToPsgi(request, maxBytes = 48 * 1024) {
  const url = new URL(request.url);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > maxBytes) throw new RangeError("Request body is too large for Perl/Wasm");
  const headers = Object.fromEntries(request.headers);
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    path = url.pathname;
  }
  return {
    method: request.method,
    path,
    query: url.search.slice(1),
    request_uri: url.pathname + url.search,
    scheme: url.protocol.slice(0, -1),
    hostname: url.hostname,
    port: url.port || (url.protocol === "https:" ? "443" : "80"),
    protocol: "HTTP/1.1",
    remote_addr: request.headers.get("cf-connecting-ip") ?? "",
    headers,
    body_base64: toBase64(bytes),
  };
}

export function psgiToResponse(result) {
  if (!result || !Number.isInteger(result.status) || result.status < 100 || result.status > 599) {
    throw new TypeError("Invalid PSGI status");
  }
  if (!Array.isArray(result.headers) || result.headers.length % 2 !== 0) {
    throw new TypeError("Invalid PSGI header list");
  }
  if (typeof result.body_base64 !== "string") {
    throw new TypeError("Invalid PSGI response body");
  }
  const headers = new Headers();
  for (let i = 0; i < result.headers.length; i += 2) {
    headers.append(result.headers[i], result.headers[i + 1]);
  }
  const body = [101, 204, 205, 304].includes(result.status) ? null : fromBase64(result.body_base64);
  return new Response(body, { status: result.status, headers });
}
