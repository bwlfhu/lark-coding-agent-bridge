import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDesktopHub } from '../../../src/ui/desktop-hub';

const id = '00000000-0000-4000-8000-000000000011';
const other = '00000000-0000-4000-8000-000000000022';
const headers = { 'X-Bridge-Hub': '1' };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

async function fixture() {
  const probe = createServer();
  const port = await new Promise<number>(resolve => probe.listen(0, '127.0.0.1',
    () => resolve((probe.address() as AddressInfo).port)));
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const members = [{ id, kind: 'dm' }];
  const rows = [id, other].map(id => ({ id, name: 'Title', kind: 'dm', workspace: 'test', updated: 123 }));
  const launch = vi.fn(async (_id: string) => {});
  const service = {
    hubPort: async () => port, hubMembers: async () => members, hubList: vi.fn(async () => rows),
  };
  const hub = await startDesktopHub(service, 'Demo', launch);
  cleanups.push(() => hub?.close());
  return { origin: 'http://127.0.0.1:' + port, members, launch, service };
}

describe('local desktop hub', () => {
  it('does not start a listener unless opted in', async () => {
    expect(await startDesktopHub(undefined, 'Demo')).toBeUndefined();
    expect(await startDesktopHub({ hubPort: async () => undefined,
      hubMembers: vi.fn(), hubList: vi.fn() }, 'Demo')).toBeUndefined();
  });

  it('filters stale results and updates membership without reloading the application', async () => {
    const { origin, service, members } = await fixture();
    const page = await fetch(origin);
    expect(await page.text()).not.toContain(id);
    const list = async () => {
      const res = await fetch(origin + '/threads', { headers });
      return (await res.json() as { threads: unknown[] }).threads;
    };
    expect(await list()).toEqual([expect.objectContaining({ id })]);
    await list();
    expect(service.hubList).toHaveBeenCalledTimes(1);
    members.splice(0, 1, { id: other, kind: 'topic' });
    expect(await list()).toEqual([expect.objectContaining({ id: other })]);
    members.length = 0;
    expect(await list()).toEqual([]);
  });

  it('opens only a linked original thread after an explicit same-origin request', async () => {
    const { origin, launch, members } = await fixture();
    const open = (key: string, from = origin) => fetch(origin + '/open/' + key,
      { method: 'POST', headers: { ...headers, Origin: from } });
    expect((await fetch(origin + '/threads')).status).toBe(404);
    expect((await fetch(origin + '/open/' + id, { headers })).status).toBe(404);
    expect((await open(id, 'http://localhost:8080')).status).toBe(404);
    expect((await open(other)).status).toBe(404);
    expect((await open(id + '?bad')).status).toBe(404);
    expect((await open(id)).status).toBe(200);
    members.length = 0;
    expect((await open(id)).status).toBe(404);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(id);
  });
});
