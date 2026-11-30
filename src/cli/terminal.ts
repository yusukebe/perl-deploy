// Small helpers for talking to a person at a terminal.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { version } from '../../package.json'

export const interactive = () => !!process.stdin.isTTY && !!process.stdout.isTTY && !process.env.CI

/** Wraps text in an ANSI color code, unless the output is piped. */
export const color = (code: number | string, text: unknown) =>
  process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : String(text)
export const dim = (text: unknown) => color(2, text)

// Not ✔ and ✘: some terminal fonts show those as other characters
export const OK = color(32, '√')
export const NG = color(31, '×')

let bannerShown = false
/** The heading above a command's output. Only at a terminal, and only once. */
export function banner(server?: string) {
  if (!process.stdout.isTTY || bannerShown) return
  bannerShown = true
  const host = server ? ` ${dim('·')} ${color('38;5;80', new URL(server).host)}` : ''
  console.log(`\n  🐪 ${color('1;38;5;223', 'Perl Deploy')}  ${dim(`v${version}`)}${host}\n`)
}

/** Shows a spinner while something is in progress. Returns the function that stops it. */
export function spinner(text: string): () => void {
  if (!process.stdout.isTTY) return () => {}
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  let i = 0
  const draw = () =>
    process.stdout.write(
      `\r\x1b[2K  ${color(36, frames[i++ % frames.length])} ${text} ${dim('...')}`
    )
  draw()
  const timer = setInterval(draw, 80)
  return () => {
    clearInterval(timer)
    process.stdout.write('\r\x1b[2K')
  }
}

export async function ask(question: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>((done) => readline.question(question, done))
  readline.close()
  return answer.trim()
}

/** Reads one key press. */
export async function readKey(): Promise<string> {
  process.stdin.setRawMode(true)
  process.stdin.resume()
  const key = await new Promise<string>((done) =>
    process.stdin.once('data', (data) => done(data.toString()))
  )
  process.stdin.setRawMode(false)
  process.stdin.pause()
  return key
}

/** How long ago, in short: 3m ago, 5h ago, 12d ago. */
export function ago(time: number | null): string {
  if (!time) return '-'
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 60 * 48) return `${Math.floor(minutes / 60)}h ago`
  return `${Math.floor(minutes / 60 / 24)}d ago`
}

/** Opens a URL in the browser. `BROWSER` overrides the command. */
export function openBrowser(url: string) {
  const [command, ...args] = process.env.BROWSER
    ? [process.env.BROWSER]
    : process.platform === 'darwin'
      ? ['open']
      : process.platform === 'win32'
        ? ['cmd', '/c', 'start', '']
        : ['xdg-open']
  const child = spawn(command, [...args, url], { stdio: 'ignore', detached: true })
  child.on('error', (error) =>
    console.error(`perl-deploy: could not open the browser (${error.message})`)
  )
  child.unref()
}
