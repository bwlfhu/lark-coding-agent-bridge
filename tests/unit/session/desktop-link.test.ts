import { mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopLinks, type DesktopTarget } from '../../../src/session/desktop-link';
import { desktopConnection, type DesktopApi, type DesktopThread } from '../../../src/session/desktop-rpc';

describe('Codex desktop session links', () => {
  let root: string, api: DesktopApi, a: DesktopTarget, b: DesktopTarget;
  const threads = new Map<string, DesktopThread>();
  const links = () => new DesktopLinks(root, 'app', root, 'Bot', use => use(api));

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-links-')));
    threads.clear();
    for (const id of ['a', 'b']) threads.set(id, { id, cwd: root, name: null, section: null });
    const identity = { scopeId: 'chat:one', agentId: 'codex' as const, cwdRealpath: root, policyFingerprint: 'one' };
    a = { identity, kind: 'topic', threadId: 'a' };
    b = { identity: { ...identity, scopeId: 'chat:two' }, kind: 'topic', threadId: 'b' };
    api = {
      list: vi.fn(async (ids: string[]) => ids.map(id => ({ ...threads.get(id)!, updatedAt: 1 }))),
      read: vi.fn(async (id: string) => ({ ...threads.get(id)! })),
      hasSection: vi.fn(async () => true),
      createSection: vi.fn(async () => 'managed'),
      move: vi.fn(async (id: string, section: string | null) => {
        threads.get(id)!.section = section ? { id: section } : null;
      }),
      name: vi.fn(async (id: string, title: string) => { threads.get(id)!.name = title; }),
    };
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('inherits a persistent group setting in new, independently scoped topics across cwd and policy changes', async () => {
    const setup = { ...a, threadId: undefined };
    await links().configureTopic(setup, 'link', false);
    expect(api.read).not.toHaveBeenCalled();
    const changed = { ...b, identity: { ...b.identity, policyFingerprint: 'changed', cwdRealpath: await realpath(tmpdir()) } };
    threads.get('b')!.cwd = changed.identity.cwdRealpath;
    await links().apply('observe', changed);
    expect(threads.get('b')?.section?.id).toBe('managed');
    const other = { ...a, identity: { ...a.identity, scopeId: 'chat-other:one' } };
    await links().apply('observe', other);
    expect(threads.get('a')?.section).toBeNull();
    expect(await links().configureTopic(changed, 'status', false)).toContain('继承（开）');
    await links().configureTopic(changed, 'unlink', true);
    expect(threads.get('b')?.section).toBeNull();
    await links().apply('observe', changed);
    expect(threads.get('b')?.section).toBeNull();
    await links().configureTopic(changed, 'reset', true);
    expect(threads.get('b')?.section?.id).toBe('managed');
    await links().apply('observe', a);
    expect(threads.get('a')?.section?.id).toBe('managed');
    threads.get('a')!.section = { id: 'manual' };
    await links().configureTopic(changed, 'unlink', false);
    expect(threads.get('a')!.section?.id).toBe('manual');
    expect(threads.get('b')?.section).toBeNull();
    await links().apply('observe', changed);
    expect(threads.get('b')?.section).toBeNull();
  });

  it('keeps a one-topic opt-in independent, and cleans up only its own group on unlink', async () => {
    await links().configureTopic(a, 'link', true);
    await links().apply('observe', b);
    expect(threads.get('b')?.section).toBeNull();
    const other = { ...b, identity: { ...b.identity, scopeId: 'chat2:two' } };
    await links().configureTopic(other, 'link', false);
    await links().configureTopic(a, 'unlink', false);
    expect(threads.get('a')!.section).toBeNull();
    expect(threads.get('b')!.section?.id).toBe('managed');
    await links().apply('observe', a);
    expect(threads.get('a')!.section).toBeNull();
  });

  it('preserves pending DM links and drops stale topic requests when group settings change', async () => {
    const dm = { ...b, kind: 'dm' as const, identity: { ...b.identity, scopeId: 'dm' } };
    await links().apply('link', { ...dm, threadId: undefined });
    await links().apply('link', { ...a, threadId: undefined });
    await links().configureTopic({ ...b, threadId: undefined }, 'unlink', false);
    await links().apply('observe', a);
    await links().apply('observe', dm);
    expect(threads.get('a')!.section).toBeNull();
    expect(threads.get('b')!.section?.id).toBe('managed');
  });

  it('does not re-pin a failed link after a group unlink with a temporary read failure', async () => {
    await links().configureTopic({ ...a, threadId: undefined }, 'link', false);
    vi.mocked(api.move).mockRejectedValueOnce(new Error('timeout'));
    await expect(links().apply('observe', b)).rejects.toThrow('timeout');
    vi.mocked(api.read).mockRejectedValueOnce(new Error('offline'));
    expect(await links().configureTopic(a, 'unlink', false)).toContain('未清理');
    await links().apply('observe', b);
    expect(threads.get('b')?.section).toBeNull();
    expect(api.move).toHaveBeenCalledTimes(1);
    await links().configureTopic(a, 'unlink', false);
    expect(await links().configureTopic(b, 'status', false)).toContain('继承（关）');
  });

  it('collects new threads in a hub without creating pins or modifying manual placements', async () => {
    await writeFile(join(root, 'desktop.json'), '{"placement":"hub","autoLinkOwnerDm":true,"hubPort":47832}');
    const dm = { ...a, kind: 'dm' as const };
    expect(await links().hubPort()).toBe(47832);
    threads.get('a')!.section = { id: 'manually-pinned' };
    await links().apply('observe', dm);
    await links().configureTopic({ ...b, threadId: undefined }, 'link', false);
    await links().apply('observe', b);
    expect(await links().hubMembers()).toEqual([{ id: 'a', kind: 'dm' }, { id: 'b', kind: 'topic' }]);
    expect(await links().apply('status', b)).toContain('已接入桌面会话列表');
    const rows = await links().hubList(await links().hubMembers());
    expect(rows[1]).toMatchObject({ id: 'b', name: '话题 b' });
    expect(rows[1]).not.toHaveProperty('cwd');
    expect(rows[1]).not.toHaveProperty('preview');
    await links().configureTopic(b, 'unlink', false);
    await links().apply('unlink', dm);
    expect(await links().hubMembers()).toEqual([]);
    expect(api.move).not.toHaveBeenCalled();
    expect(api.createSection).not.toHaveBeenCalled();
    expect(threads.get('a')?.section?.id).toBe('manually-pinned');
  });

  it('replaces only the owner DM in the directory, even if the old thread disappeared', async () => {
    await writeFile(join(root, 'desktop.json'), '{"placement":"hub","autoLinkOwnerDm":true}');
    await links().apply('observe', { ...a, kind: 'dm' });
    threads.delete('a');
    await links().apply('observe', { ...b, kind: 'dm' });
    expect(await links().hubMembers()).toEqual([{ id: 'b', kind: 'dm' }]);
    expect(api.move).not.toHaveBeenCalled();
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  it('reports already linked threads in the hub when old pins are released and supports switching back', async () => {
    const prefs = join(root, 'desktop.json');
    await writeFile(prefs, '{"placement":"pinned"}');
    await links().apply('link', a);
    threads.get('a')!.section = null;
    await writeFile(prefs, '{"placement":"hub"}');
    expect(await links().apply('status', a)).toContain('已接入桌面会话列表');
    await links().apply('link', a);
    expect(threads.get('a')!.section).toBeNull();
    await writeFile(prefs, '{"placement":"pinned"}');
    expect(await links().apply('status', a)).toContain('未接入');
    await links().apply('link', a);
    expect(threads.get('a')!.section).not.toBeNull();
    await links().apply('unlink', a);
    expect(threads.get('a')!.section).toBeNull();
  });

  it('can clear hub-only topics without starting an app server', async () => {
    await writeFile(join(root, 'desktop.json'), '{"placement":"hub"}');
    await links().configureTopic(a, 'link', false);
    await links().apply('observe', b);
    const offline = new DesktopLinks(root, 'app', root, 'Bot', async () => { throw Error('offline'); });
    await offline.configureTopic(a, 'unlink', false);
    expect(await links().hubMembers()).toEqual([]);
  });

  it('rotates the owner DM after a previous native thread was deleted', async () => {
    const prefs = join(root, 'desktop.json');
    await writeFile(prefs, '{"placement":"pinned"}');
    await links().apply('link', { ...a, kind: 'dm' });
    threads.delete('a');
    vi.mocked(api.list).mockResolvedValue([]);
    await writeFile(prefs, '{"placement":"hub","autoLinkOwnerDm":true}');
    await links().apply('observe', { ...b, kind: 'dm' });
    expect(await links().hubMembers()).toEqual([{ id: 'b', kind: 'dm' }]);
  });

  it('selects one topic even at a shared cwd and survives restart without duplicate moves', async () => {
    await links().apply('link', a, 'Review');
    await links().apply('link', a);
    expect(threads.get('a')).toMatchObject({ section: { id: 'managed' }, name: 'Bot · Review', cwd: root });
    expect(threads.get('b')?.section).toBeNull();
    expect(await links().apply('status', a)).toContain('已接入');
    expect(api.move).toHaveBeenCalledTimes(1);
    await links().apply('unlink', a);
    await links().apply('unlink', a);
    await links().apply('observe', a);
    expect(threads.get('a')?.section).toBeNull();
    expect(api.move).toHaveBeenCalledTimes(2);
    expect((await stat(join(root, (await readdir(root)).find(name => name.startsWith('desktop-links-'))!))).mode & 0o777).toBe(0o600);
  });

  it('serializes two concurrent topics and protects manual placement and names', async () => {
    threads.get('a')!.name = 'User title';
    await Promise.all([links().apply('link', a), links().apply('link', b)]);
    expect(api.createSection).toHaveBeenCalledTimes(1);
    expect(threads.get('a')?.name).toBe('User title');
    threads.get('a')!.section = { id: 'Pinned' };
    await links().apply('unlink', a);
    await links().apply('link', a);
    expect(threads.get('a')?.section?.id).toBe('Pinned');
    expect(threads.get('b')?.section?.id).toBe('managed');
  });

  it('matches a pending link only by complete identity and supports cancellation', async () => {
    const empty = { ...a, threadId: undefined };
    await links().apply('link', empty, 'Before first turn');
    await links().apply('observe', b);
    await links().apply('observe', { ...a, identity: { ...a.identity, policyFingerprint: 'other' } });
    expect(api.read).not.toHaveBeenCalled();
    await links().apply('observe', a);
    expect(threads.get('a')?.name).toBe('Bot · Before first turn');
    await links().apply('link', { ...b, threadId: undefined });
    await links().apply('unlink', { ...b, threadId: undefined });
    await links().apply('observe', b);
    expect(threads.get('b')?.section).toBeNull();
  });

  it('activates only the current owner DM when opted in and respects explicit unlink', async () => {
    const dm = { ...a, kind: 'dm' as const };
    await links().apply('observe', dm);
    expect(api.read).not.toHaveBeenCalled();
    await writeFile(join(root, 'desktop.json'), '{"autoLinkOwnerDm":true}');
    await links().apply('observe', dm);
    await links().apply('observe', b);
    expect(threads.get('a')?.section?.id).toBe('managed');
    expect(threads.get('b')?.section).toBeNull();
    const next = { ...dm, threadId: 'b' };
    await links().apply('observe', next);
    expect(threads.get('a')?.section).toBeNull();
    expect(threads.get('b')?.section?.id).toBe('managed');
    await links().apply('unlink', next);
    await links().apply('observe', next);
    expect(threads.get('b')?.section).toBeNull();
  });

  it('fails closed for mismatched linked paths and transport errors without blocking other threads', async () => {
    await links().apply('link', a);
    expect(await links().checkResume('a', root)).toBeUndefined();
    threads.get('a')!.cwd = await realpath(tmpdir());
    expect(await links().checkResume('a', root)).toContain('工作目录不一致');
    expect(await links().apply('link', a)).toContain('工作目录不一致');
    vi.mocked(api.read).mockRejectedValue(new Error('service unavailable'));
    expect(await links().checkResume('a', root)).toContain('已暂停');
    expect(await links().checkResume('b', root)).toBeUndefined();
  });

  it('isolates app and home changes from previous links', async () => {
    await links().apply('link', a);
    const other = new DesktopLinks(root, 'other', root, 'Other', use => use(api));
    const moved = new DesktopLinks(root, 'app', join(root, 'new'), 'Bot', use => use(api));
    vi.mocked(api.read).mockRejectedValue(new Error('must not read previous identity'));
    expect(await other.checkResume('a', root)).toBeUndefined();
    expect(await moved.checkResume('b', root)).toBeUndefined();
  });

  it('can undo a move committed before the transport fails', async () => {
    vi.mocked(api.move).mockImplementationOnce(async id => {
      threads.get(id)!.section = { id: 'managed' };
      throw new Error('reply lost');
    });
    await expect(links().apply('link', a)).rejects.toThrow('reply lost');
    await links().apply('unlink', a);
    expect(threads.get('a')!.section).toBeNull();
  });

  it('retries old DM cleanup after a lost RPC without creating another thread', async () => {
    await links().apply('link', { ...a, kind: 'dm' });
    const realRead = api.read;
    const failing: DesktopApi = {
      ...api, read: async id => {
        if (id === 'a') throw new Error('offline');
        return realRead(id);
      },
    };
    const offline = new DesktopLinks(root, 'app', root, 'Bot', use => use(failing));
    await expect(offline.apply('link', { ...b, kind: 'dm' })).rejects.toThrow('offline');
    await links().apply('observe', { ...b, kind: 'dm' });
    expect(threads.get('a')!.section).toBeNull();
    expect(threads.get('b')!.section?.id).toBe('managed');
  });

  it('recreates a manually deleted section only on a new link', async () => {
    await links().apply('link', a);
    threads.get('a')!.section = null;
    vi.mocked(api.hasSection).mockResolvedValue(false);
    vi.mocked(api.createSection).mockResolvedValue('replacement');
    await links().apply('observe', a);
    expect(threads.get('a')!.section).toBeNull();
    await links().apply('link', a);
    expect(threads.get('a')!.section?.id).toBe('replacement');
  });

  it('rechecks current binding when the workspace changes during automatic DM linking', async () => {
    await writeFile(join(root, 'desktop.json'), '{"autoLinkOwnerDm":true}');
    await links().apply('link', { ...a, kind: 'dm' });
    const isCurrent = vi.fn(async () => false).mockResolvedValueOnce(true);
    await links().apply('observe', { ...b, kind: 'dm', isCurrent });
    expect(isCurrent).toHaveBeenCalledTimes(2);
    expect(threads.get('a')!.section?.id).toBe('managed');
    expect(threads.get('b')!.section).toBeNull();
  });

  it('can use the built-in pins, retaining manual pins and remembering placement across preference changes', async () => {
    const pinned = '01984de2-8f74-7c91-a3b2-5c5e937cf318';
    const config = join(root, 'desktop.json');
    await writeFile(config, '{"placement":"pinned"}');
    threads.get('b')!.section = { id: pinned };
    await links().apply('link', a);
    await links().apply('link', b);
    expect(api.createSection).not.toHaveBeenCalled();
    expect(threads.get('a')!.section?.id).toBe(pinned);
    expect(await links().apply('status', a)).toContain('已接入');
    await writeFile(config, '{}');
    await links().apply('unlink', a);
    await links().apply('unlink', b);
    expect(threads.get('a')!.section).toBeNull();
    expect(threads.get('b')!.section?.id).toBe(pinned);
    expect(api.move).toHaveBeenCalledTimes(2);
  });

  it('does not fall back to an arbitrary section when the reserved pin id is unavailable', async () => {
    await writeFile(join(root, 'desktop.json'), '{"placement":"pinned"}');
    vi.mocked(api.hasSection).mockResolvedValue(false);
    await expect(links().apply('link', a)).rejects.toThrow('Pinned desktop section unavailable');
    expect(api.move).not.toHaveBeenCalled();
  });

  it('rejects an unavailable binary instead of hanging', async () => {
    await expect(desktopConnection(join(root, 'missing'), root, 200)(client => client.read('a'))).rejects.toThrow();
  });
});
