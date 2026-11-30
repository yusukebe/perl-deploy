import { expect, test } from 'vite-plus/test'
import { routeCgi } from '../packages/server/src/sandbox/cgi'

const bytes = (text: string) => new TextEncoder().encode(text)
const files = {
  'bbs.cgi': bytes('#!/usr/bin/perl'),
  'index.html': bytes('<a href="bbs.cgi">BBS</a>'),
  'img/logo.gif': bytes('GIF89a'),
  'data/.htaccess': bytes('Deny from all'),
  'data/log.cgi': bytes('1<>hello'),
}

test('a .cgi file is run by Perl, and the rest of the path is PATH_INFO', () => {
  expect(routeCgi('/bbs.cgi', files)).toEqual({ script: '/bbs.cgi', pathInfo: '' })
  expect(routeCgi('/bbs.cgi/page/2', files)).toEqual({ script: '/bbs.cgi', pathInfo: '/page/2' })
})

test('other files are served as they are', async () => {
  const route = routeCgi('/img/logo.gif', files)
  if (!('response' in route)) throw new Error('expected a response')
  expect(route.response.headers.get('content-type')).toBe('image/gif')
  expect(await route.response.text()).toBe('GIF89a')
})

test('a directory serves its index.html', async () => {
  const route = routeCgi('/', files)
  expect('response' in route && (await route.response.text())).toContain('BBS')
})

test('.htaccess with "deny from all" hides the directory, and dot files are never served', () => {
  for (const path of ['/data/log.cgi', '/data/.htaccess', '/.git/config', '/../secret']) {
    const route = routeCgi(path, files)
    expect('response' in route && route.response.status).toBe(403)
  }
})
