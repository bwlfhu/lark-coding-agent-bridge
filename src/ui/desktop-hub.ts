import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import type { DesktopLinks } from '../session/desktop-link';
import { send, sendHtml, sendJson } from './http';
import page from './desktop-hub.html';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Directory = Pick<DesktopLinks, 'hubPort' | 'hubMembers' | 'hubList'>;

// Only the installed Codex URL handler may launch. No command, path or raw URL
// comes from the browser. Unsupported systems use the page's direct links.
async function openThread(id: string): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('Use direct link');
  await promisify(execFile)('/usr/bin/open', ['codex://threads/' + id], { timeout: 5000 });
}

export async function startDesktopHub(
  links: Directory | undefined,
  name: string,
  launch: (id: string) => Promise<void> = openThread,
) {
  const port = await links?.hubPort();
  if (!links || !port) return;
  const host = '127.0.0.1:' + port;
  type Rows = Awaited<ReturnType<Directory['hubList']>>;
  let cache: { key: string; until: number; rows: Promise<Rows> } | undefined;
  // Read membership on every request. Only poll Codex metadata while the page is visible.
  async function list(source: Directory, force: boolean) {
    const members = (await source.hubMembers()).filter(m => uuid.test(m.id));
    const key = JSON.stringify(members);
    if (!cache || cache.key !== key || cache.until <= Date.now() || force) {
      const rows = source.hubList(members);
      cache = { key, until: Date.now() + 60_000, rows };
      void rows.catch(() => { if (cache?.rows === rows) cache = undefined; });
    }
    const rows = await cache.rows;
    const allowed = new Set(members.map(m => m.id));
    return rows.filter(row => allowed.has(row.id));
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const reject = () => send(res, 404, 'text/plain', 'Not found');
    if (req.headers.host !== host) return reject();
    const origin = req.headers.origin;
    if (origin && origin !== 'http://' + host) return reject();
    if (req.method === 'GET' && req.url === '/') return sendHtml(res, page);
    if (req.headers['x-bridge-hub'] !== '1' ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return reject();
    try {
      if (req.method === 'GET' && (req.url === '/threads' || req.url === '/threads?refresh')) {
        const threads = await list(links, req.url.endsWith('?refresh'));
        return sendJson(res, 200, { name, threads, native: process.platform === 'darwin' });
      }
      if (req.method === 'POST' && origin === 'http://' + host && req.url?.startsWith('/open/')) {
        const id = req.url.slice('/open/'.length);
        if (!uuid.test(id) || !(await list(links, false)).some(t => t.id === id)) return reject();
        await launch(id);
        return sendJson(res, 200, { opened: true });
      }
      return reject();
    } catch {
      return sendJson(res, 503, { error: 'unavailable' });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  server.unref();
  return { close() { server.close(); server.closeAllConnections(); } };
}
