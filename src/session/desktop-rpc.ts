import { createInterface } from 'node:readline';
import { mergeProcessEnv, spawnProcess } from '../platform/spawn';

export interface DesktopThread {
  id: string;
  cwd: string;
  name: string | null;
  section: { id: string } | null;
}

export type DesktopSummary = Pick<DesktopThread, 'id' | 'cwd' | 'name'> & { updatedAt: number };

export interface DesktopApi {
  list(ids: string[]): Promise<DesktopSummary[]>;
  read(id: string): Promise<DesktopThread>;
  hasSection(id: string): Promise<boolean>;
  createSection(name: string): Promise<string>;
  move(threadId: string, sectionId: string | null): Promise<void>;
  name(threadId: string, name: string): Promise<void>;
}

export type DesktopConnection = <T>(use: (api: DesktopApi) => Promise<T>) => Promise<T>;

// Metadata only. Never load a turn, resume a writer or modify projects / permissions.
export function desktopConnection(binary: string, home: string, timeoutMs = 6000): DesktopConnection {
  return async (use) => {
    const child = spawnProcess(binary, ['app-server', '--listen', 'stdio://'], {
      env: mergeProcessEnv(process.env, { CODEX_HOME: home }),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const input = child.stdin!;
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    let seq = 0;
    let closed = false;
    let pending: { resolve(value: unknown): void; reject(err: Error): void } | undefined;
    const fail = () => {
      closed = true;
      pending?.reject(new Error('Desktop metadata service unavailable'));
      pending = undefined;
    };
    child.on('error', fail);
    input.on('error', fail);
    lines.on('error', fail);
    lines.on('close', fail);
    lines.on('line', line => {
      if (!pending) return;
      try {
        const msg = JSON.parse(line);
        if (msg?.id !== seq) return;
        if (msg.error || !msg.result) pending.reject(new Error('Desktop metadata request failed'));
        else pending.resolve(msg.result);
        pending = undefined;
      } catch { fail(); }
    });

    function request<T>(method: string, params: object): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (closed || pending) return reject(new Error('Desktop transport not ready'));
        const timer = setTimeout(fail, timeoutMs);
        pending = {
          resolve(value) { clearTimeout(timer); resolve(value as T); },
          reject(err) { clearTimeout(timer); reject(err); },
        };
        input.write(JSON.stringify({ method, id: ++seq, params }) + '\n');
      });
    }

    try {
      await request('initialize', {
        clientInfo: { name: 'lark-channel-bridge', title: 'Lark Channel Bridge', version: '1' },
        capabilities: null,
      });
      input.write('{"method":"initialized","params":{}}\n');
      return await use({
        async list(ids) {
          const result: DesktopSummary[] = [];
          for (let offset = 0; offset < ids.length; offset += 100) {
            const includedThreadIds = ids.slice(offset, offset + 100);
            const page = await request<{ data: DesktopSummary[] }>('thread/list', {
              includedThreadIds, sourceKinds: ['exec', 'cli', 'vscode', 'appServer', 'unknown'],
              modelProviders: [], archived: false, useStateDbOnly: true, limit: 100,
            });
            for (const { id, cwd, name, updatedAt } of page.data) {
              if (includedThreadIds.includes(id)) result.push({ id, cwd, name, updatedAt });
            }
          }
          return result;
        },
        async read(threadId) {
          const { thread } = await request<{ thread: DesktopThread }>('thread/read', { threadId, includeTurns: false });
          if (thread.id !== threadId || !thread.cwd || (thread.section !== null && !thread.section?.id)) {
            throw new Error('Unsupported desktop thread metadata');
          }
          return thread;
        },
        async hasSection(id) {
          let cursor: string | null = null;
          do {
            const page: { data: { id: string }[]; nextCursor: string | null } =
              await request('threadSection/list', { cursor, limit: 100 });
            if (page.data.some(section => section.id === id)) return true;
            cursor = page.nextCursor;
          } while (cursor);
          return false;
        },
        async createSection(name) {
          const { section } = await request<{ section: { id: string } }>('threadSection/create', { name });
          if (!section?.id) throw new Error('Missing desktop section');
          return section.id;
        },
        async move(threadId, sectionId) {
          await request('thread/section/move', { threadId, sectionId });
        },
        async name(threadId, name) {
          await request('thread/name/set', { threadId, name });
        },
      });
    } finally {
      lines.close();
      input.end();
      const stop = setTimeout(() => child.kill('SIGKILL'), 1200);
      stop.unref();
      child.once('close', () => clearTimeout(stop));
    }
  };
}
