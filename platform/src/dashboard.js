// 管理画面。デプロイ済みアプリの一覧、ファイルの中身、削除。
// Basic認証で守る（ユーザー名は何でもよく、パスワードはデプロイ用トークン）。
import { Hono } from "hono";
import { basicAuth } from "hono/basic-auth";
import { html } from "hono/html";
import { appUrl } from "./index.js";

export const dashboard = new Hono();

dashboard.use(
  "*",
  basicAuth({
    realm: "Perl Deploy",
    verifyUser: (_username, password, c) => !!c.env.DEPLOY_TOKEN && password === c.env.DEPLOY_TOKEN,
  }),
);

const STYLE = `
  :root {
    color-scheme: light dark;
    --bg: #f6f5f1; --panel: #ffffff; --text: #1f2328; --muted: #6b7280;
    --line: #e2e0d8; --accent: #2a5db0; --danger: #b3261e; --code: #f0eee8;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #14161a; --panel: #1c1f25; --text: #e6e6e6; --muted: #9aa0aa;
      --line: #2c313a; --accent: #7fb0ff; --danger: #ff8a80; --code: #111318;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font: 15px/1.6 -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
  }
  main { max-width: 960px; margin: 0 auto; padding: 24px 16px 64px; }
  header { display: flex; align-items: baseline; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; }
  h1 { font-size: 20px; margin: 0; }
  h1 a { color: inherit; text-decoration: none; }
  h2 { font-size: 16px; margin: 28px 0 10px; }
  a { color: var(--accent); }
  .muted { color: var(--muted); }
  .mono, code, pre { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 13px; }
  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { font-size: 12px; font-weight: 600; color: var(--muted); }
  tr:last-child td { border-bottom: 0; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .empty { padding: 32px 16px; text-align: center; color: var(--muted); }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .stat { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
  .stat b { display: block; font-size: 20px; font-variant-numeric: tabular-nums; }
  .stat span { font-size: 12px; color: var(--muted); }
  pre { margin: 0; padding: 14px; background: var(--code); overflow-x: auto; line-height: 1.5; }
  .panel.error { border-color: var(--danger); }
  td.bad { color: var(--danger); font-weight: 600; }
  pre.inline { white-space: pre-wrap; padding: 8px 12px; border-radius: 6px; }
  .badge { font-size: 11px; color: var(--danger); border: 1px solid var(--danger); border-radius: 4px; padding: 1px 6px; margin-left: 6px; }
  .badge.guest { color: var(--muted); border-color: var(--muted); }
  button.danger {
    font: inherit; color: var(--danger); background: transparent;
    border: 1px solid var(--danger); border-radius: 6px; padding: 6px 14px; cursor: pointer;
  }
`;

function page(title, body) {
  return html`<!doctype html>
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} - Perl Deploy</title>
        <style>
          ${STYLE}
        </style>
      </head>
      <body>
        <main>${body}</main>
      </body>
    </html>`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(ms) {
  if (!ms) return "-";
  return new Date(ms).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
}

dashboard.get("/", async (c) => {
  const entries = await c.env.REGISTRY.getByName("global").list();
  const summaries = await Promise.all(entries.map((entry) => c.env.APPS.getByName(entry.name).summary()));
  const apps = entries.map((entry, i) => ({ ...entry, ...summaries[i] })).filter((app) => app.version);
  const guests = apps.filter((app) => app.owner !== "admin").length;
  const requestUrl = new URL(c.req.url);

  return c.html(
    page(
      "アプリ一覧",
      html`<header>
          <h1>Perl Deploy</h1>
          <span class="muted">デプロイ済みのアプリ ${apps.length} 件（うちゲスト ${guests} 件）</span>
        </header>
        <div class="panel">
          ${apps.length === 0
            ? html`<div class="empty">まだ何もデプロイされていません</div>`
            : html`<table>
                <tr>
                  <th>名前</th>
                  <th>URL</th>
                  <th class="num">版</th>
                  <th class="num">ファイル</th>
                  <th class="num">サイズ</th>
                  <th class="num">アクセス</th>
                  <th>最終デプロイ</th>
                </tr>
                ${apps.map((app) => {
                  const url = appUrl(requestUrl, app.name, c.env.BASE_DOMAIN);
                  return html`<tr>
                    <td>
                      <a href="/dashboard/apps/${app.name}"><b>${app.name}</b></a>
                      ${app.owner !== "admin" ? html`<span class="badge guest">ゲスト</span>` : ""}
                      ${app.lastError ? html`<span class="badge">エラー</span>` : ""}
                    </td>
                    <td class="mono"><a href="${url}">${url}</a></td>
                    <td class="num">v${app.version}</td>
                    <td class="num">${app.fileCount}</td>
                    <td class="num">${formatBytes(app.bytes)}</td>
                    <td class="num">${app.hits}</td>
                    <td>${formatTime(app.deployedAt)}</td>
                  </tr>`;
                })}
              </table>`}
        </div>`,
    ),
  );
});

dashboard.get("/apps/:name", async (c) => {
  const name = c.req.param("name");
  const store = c.env.APPS.getByName(name);
  const summary = await store.summary();
  if (!summary) return c.html(page("見つかりません", html`<p>${name} はデプロイされていません。<a href="/dashboard">一覧へ</a></p>`), 404);
  const files = await store.listFiles();
  const logs = (await store.logs({ limit: 30 })).reverse();
  const url = appUrl(new URL(c.req.url), name, c.env.BASE_DOMAIN);

  return c.html(
    page(
      name,
      html`<header>
          <h1><a href="/dashboard">Perl Deploy</a> / ${name}</h1>
          <a class="mono" href="${url}">${url}</a>
        </header>
        <div class="stats">
          <div class="stat"><b>v${summary.version}</b><span>バージョン</span></div>
          <div class="stat"><b>${summary.hits}</b><span>アクセス数</span></div>
          <div class="stat"><b>${summary.fileCount}</b><span>ファイル</span></div>
          <div class="stat"><b>${formatBytes(summary.bytes)}</b><span>サイズ</span></div>
        </div>
        <p class="muted">
          最終デプロイ: ${formatTime(summary.deployedAt)} ／ 最終アクセス: ${formatTime(summary.lastAccessAt)} ／
          エントリ: <code>${summary.entry}</code>
        </p>
        ${summary.lastError
          ? html`<h2>直近のエラー</h2>
              <p class="muted">${formatTime(summary.lastError.at)}</p>
              <div class="panel error"><pre>${summary.lastError.message}</pre></div>`
          : ""}
        <h2>直近のリクエスト</h2>
        <div class="panel">
          ${logs.length === 0
            ? html`<div class="empty">まだアクセスがありません</div>`
            : html`<table>
                <tr>
                  <th>時刻</th>
                  <th>リクエスト</th>
                  <th class="num">結果</th>
                  <th class="num">時間</th>
                </tr>
                ${logs.map(
                  (log) =>
                    html`<tr>
                        <td>${formatTime(log.at)}</td>
                        <td class="mono">${log.method} ${log.path}</td>
                        <td class="num ${log.status >= 500 ? "bad" : ""}">${log.status}</td>
                        <td class="num">${log.ms} ms</td>
                      </tr>
                      ${log.error || log.output
                        ? html`<tr>
                            <td colspan="4"><pre class="inline">${[log.error, log.output].filter(Boolean).join("\n")}</pre></td>
                          </tr>`
                        : ""}`,
                )}
              </table>`}
        </div>
        <h2>ファイル</h2>
        <div class="panel">
          <table>
            <tr>
              <th>パス</th>
              <th class="num">サイズ</th>
            </tr>
            ${files.map(
              (file) =>
                html`<tr>
                  <td class="mono">
                    <a href="/dashboard/apps/${name}/file?path=${encodeURIComponent(file.path)}">${file.path}</a>
                  </td>
                  <td class="num">${formatBytes(file.bytes)}</td>
                </tr>`,
            )}
          </table>
        </div>
        <h2>削除</h2>
        <form method="post" action="/dashboard/apps/${name}/delete">
          <button class="danger" type="submit">${name} を削除する</button>
          <span class="muted">ファイルとアクセス数が消えます。元に戻せません。</span>
        </form>`,
    ),
  );
});

dashboard.get("/apps/:name/file", async (c) => {
  const name = c.req.param("name");
  const path = c.req.query("path") ?? "";
  const base64 = await c.env.APPS.getByName(name).readFile(path);
  if (base64 === null) return c.html(page("見つかりません", html`<p>ファイルがありません。<a href="/dashboard/apps/${name}">戻る</a></p>`), 404);

  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  let text = null;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // UTF-8でなければバイナリ扱い（画像や、Shift_JISの古いCGIなど）
  }

  return c.html(
    page(
      `${name}/${path}`,
      html`<header>
          <h1><a href="/dashboard">Perl Deploy</a> / <a href="/dashboard/apps/${name}">${name}</a> / ${path}</h1>
          <span class="muted">${formatBytes(bytes.length)}</span>
        </header>
        <div class="panel">
          ${text === null ? html`<div class="empty">UTF-8のテキストではないため表示できません</div>` : html`<pre>${text}</pre>`}
        </div>`,
    ),
  );
});

dashboard.post("/apps/:name/delete", async (c) => {
  // 他サイトからのフォーム送信で消されないよう、送信元が自分自身であることを確かめる
  if (c.req.header("origin") !== new URL(c.req.url).origin) return c.text("Forbidden\n", 403);
  const name = c.req.param("name");
  await c.env.APPS.getByName(name).destroy();
  await c.env.REGISTRY.getByName("global").remove(name);
  return c.redirect("/dashboard");
});
