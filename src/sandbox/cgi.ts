// Decides what a request to a directory of CGI scripts means. The rules are those of an old shared host:
//
//   - `*.cgi` files are run by Perl (`/bbs.cgi/extra` runs bbs.cgi with PATH_INFO `/extra`)
//   - other files are served as they are; a directory serves its index.html
//   - nothing under a directory whose `.htaccess` says `deny from all` is served

type Files = Record<string, Uint8Array>
type Route = { response: Response } | { script: string; pathInfo: string }

const MIME: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  txt: 'text/plain',
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  json: 'application/json',
  xml: 'application/xml',
  ttf: 'font/ttf',
}

const forbidden = () => ({ response: new Response('Forbidden\n', { status: 403 }) })

export function routeCgi(pathname: string, files: Files): Route {
  const parts = pathname.split('/').filter(Boolean)
  if (parts.some((part) => part === '..' || part.startsWith('.'))) return forbidden()

  for (let i = 0; i < parts.length; i++) {
    const script = parts.slice(0, i + 1).join('/')
    if (!script.endsWith('.cgi') || !files[script]) continue
    if (denied(script, files)) return forbidden()
    const rest = parts.slice(i + 1).join('/')
    return { script: '/' + script, pathInfo: rest && '/' + rest }
  }

  let path = parts.join('/')
  if (!files[path]) {
    const index = (path ? path + '/' : '') + 'index.html'
    if (!files[index]) return { response: new Response('Not Found\n', { status: 404 }) }
    // Relative links in the page only work when the directory URL ends with a slash
    if (!pathname.endsWith('/'))
      return {
        response: new Response(null, { status: 301, headers: { location: pathname + '/' } }),
      }
    path = index
  }
  if (denied(path, files)) return forbidden()
  const type = MIME[path.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream'
  return { response: new Response(files[path], { headers: { 'content-type': type } }) }
}

/** Is there a `.htaccess` with `deny from all` in the directory of `path`, or in any directory above it? */
function denied(path: string, files: Files): boolean {
  const dirs = path.split('/').slice(0, -1)
  for (let i = dirs.length; i >= 0; i--) {
    const htaccess = files[[...dirs.slice(0, i), '.htaccess'].join('/')]
    if (htaccess && /deny\s+from\s+all/i.test(new TextDecoder().decode(htaccess))) return true
  }
  return false
}
