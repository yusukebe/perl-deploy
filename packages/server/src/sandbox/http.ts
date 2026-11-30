// Converts between a Web Request / Response and what psgi.pl takes and returns.

/** The request as psgi.pl wants it. The body is passed next to it, as hex. */
export type PsgiRequest = {
  method: string
  script_name: string
  path: string
  query: string
  request_uri: string
  scheme: string
  hostname: string
  port: string
  remote_addr: string
  headers: Record<string, string>
}

// The request travels to Perl inside a piece of Perl source. 1 MiB works; 4 MiB runs out of memory
const MAX_BODY_BYTES = 1024 * 1024

export async function toPsgi(
  request: Request,
  base: string
): Promise<{ psgi: PsgiRequest; body: Uint8Array }> {
  const url = new URL(request.url)
  const body = new Uint8Array(await request.arrayBuffer())
  if (body.length > MAX_BODY_BYTES) throw new RangeError('Request body is too large')
  let path = url.pathname
  try {
    path = decodeURIComponent(path)
  } catch {
    // Keep the raw path if it is not valid percent-encoding
  }
  const psgi = {
    method: request.method,
    script_name: base,
    path,
    query: url.search.slice(1),
    request_uri: base + url.pathname + url.search,
    scheme: url.protocol.slice(0, -1),
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? '443' : '80'),
    remote_addr: request.headers.get('cf-connecting-ip') ?? '',
    headers: Object.fromEntries(request.headers),
  }
  return { psgi, body }
}

/** `output` is what psgi.pl returns: a line of JSON with the status and the headers, then the body as hex. */
export function toResponse(output: string): Response {
  const newline = output.indexOf('\n')
  const { status, headers } = JSON.parse(output.slice(0, newline)) as {
    status: number
    headers: string[]
  }
  const result = new Headers()
  for (let i = 0; i < headers.length; i += 2) result.append(headers[i], headers[i + 1])
  const noBody = [101, 204, 205, 304].includes(status)
  return new Response(noBody ? null : Uint8Array.fromHex(output.slice(newline + 1)), {
    status,
    headers: result,
  })
}
