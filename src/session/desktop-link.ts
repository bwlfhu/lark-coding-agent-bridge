import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Controls } from '../commands';
import { resolveAppPaths } from '../config/app-paths';
import { writeFileAtomic } from '../platform/atomic-write';
import { sessionCatalogKey, type SessionCatalogIdentity } from './catalog';
import { desktopConnection, type DesktopApi, type DesktopConnection } from './desktop-rpc';

export interface DesktopTarget {
  identity: SessionCatalogIdentity;
  threadId?: string;
  kind: 'dm' | 'topic' | 'group';
  isCurrent?: () => Promise<boolean>;
}
export type DesktopAction = 'link' | 'unlink' | 'status' | 'observe';

interface LinkState {
  section?: string;
  managedPins?: string[];
  ownerDm?: string;
  // These keys are independent of the Codex cwd and policy fingerprint.
  groups?: Record<string, boolean>;
  topicOverrides?: Record<string, boolean>;
  topicThreads?: Record<string, string>;
  linked: string[];
  linking?: string[];
  ignored: string[];
  pending: Record<string, string>;
}

// Reserved built-in Pinned section in Codex. Verify availability before use.
// Matching the localized name would let a user-created namesake capture links.
const PINNED = '01984de2-8f74-7c91-a3b2-5c5e937cf318';

function placement(state: LinkState, id: string): string | undefined {
  return state.managedPins?.includes(id) ? PINNED : state.section;
}

function topicPolicy(state: LinkState, scope: string) {
  const [chatId] = scope.split(':');
  const group = chatId ? state.groups?.[chatId] : undefined;
  const override = state.topicOverrides?.[scope];
  return { group, override, enabled: override ?? group };
}

const mismatch = '工作目录不一致。请先核对飞书与桌面工作区，或使用 /new 另开会话。';
const unavailable = '无法核对已接入的桌面会话，已暂停续聊。请稍后重试或检查桌面连接。';
const manual = '该会话已在其他分组或已手动置顶，保留原位置。';
const waiting = '已等待接入，下一次实际任务创建会话后生效。';
const queue = new Map<string, Promise<void>>();

// The daemon owns the profile lock. Serialize state changes across simultaneous topics.
function serialized<T>(path: string, work: () => Promise<T>): Promise<T> {
  const next = (queue.get(path) ?? Promise.resolve()).then(work);
  const tail = next.then(() => {}, () => {});
  queue.set(path, tail);
  void tail.then(() => { if (queue.get(path) === tail) queue.delete(path); });
  return next;
}

async function jsonOr<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw err;
  }
}

export function desktopFor(controls: Controls, botName?: string): DesktopLinks | undefined {
  const cfg = controls.profileConfig;
  if (cfg.agentKind !== 'codex' || !cfg.codex?.binaryPath) return;
  const { profileDir } = resolveAppPaths({ rootDir: dirname(controls.configPath), profile: controls.profile });
  const home = resolve(cfg.codex.codexHome || (cfg.codex.inheritCodexHome === false
    ? join(profileDir, 'codex-home') : process.env.CODEX_HOME || join(homedir(), '.codex')));
  return new DesktopLinks(profileDir, cfg.accounts.app.id, home, botName || controls.profile,
    desktopConnection(cfg.codex.binaryPath, home));
}

export class DesktopLinks {
  private readonly path: string;
  constructor(
    private readonly dir: string,
    private readonly appId: string,
    private readonly home: string,
    private readonly botName: string,
    private readonly connect: DesktopConnection,
  ) {
    const key = createHash('sha256').update(JSON.stringify([appId, home])).digest('hex');
    this.path = join(dir, 'desktop-links-' + key + '.json');
  }

  private async state(): Promise<LinkState> {
    const store = await jsonOr(this.path, {
      appId: this.appId, home: this.home, linked: [] as string[], ignored: [] as string[], pending: {},
    });
    if (store.appId !== this.appId || store.home !== this.home) {
      throw new Error('Desktop link storage belongs to another profile or Codex home');
    }
    return store;
  }

  private save(state: LinkState) {
    return writeFileAtomic(this.path, JSON.stringify({ ...state, appId: this.appId, home: this.home }) + '\n', { mode: 0o600 });
  }

  // Called after resolving the real resume target, before spawning exec resume -C.
  async checkResume(threadId: string, cwd: string): Promise<string | undefined> {
    try {
      const state = await this.state();
      if (!state.linked.includes(threadId) && !state.linking?.includes(threadId)) return;
      const thread = await this.connect(api => api.read(threadId));
      if (await realpath(thread.cwd) !== cwd) return mismatch;
    } catch { return unavailable; }
  }

  // Configuration and placement share a lock with event-driven linking.
  async configureTopic(
    target: DesktopTarget,
    action: 'link' | 'unlink' | 'reset' | 'status',
    topicOnly: boolean,
    title = '',
    catalog: readonly { scopeId: string; threadId?: string }[] = [],
  ): Promise<string> {
    const scope = target.identity.scopeId;
    const [chatId, topicId] = scope.split(':');
    if (target.kind !== 'topic' || !chatId || !topicId || (action === 'reset' && !topicOnly)) {
      throw new Error('Expected topic scope');
    }
    return serialized(this.path, async () => {
      const state = await this.state();
      const affected = (key: string) => topicOnly ? key === scope : key.startsWith(chatId + ':');
      if (action !== 'status') {
        if (action === 'reset') delete state.topicOverrides?.[scope];
        else if (topicOnly) (state.topicOverrides ??= {})[scope] = action === 'link';
        else (state.groups ??= {})[chatId] = action === 'link';
        // Group unlink explicitly closes all managed topics, including prior opt-ins.
        if (!topicOnly && action === 'unlink') {
          for (const key of Object.keys(state.topicOverrides ?? {})) {
            if (affected(key)) delete state.topicOverrides![key];
          }
        }
        for (const key of Object.keys(state.pending)) {
          if (affected(key.split('\x1f')[0]!)) delete state.pending[key];
        }
        // Recover ownership of pre-upgrade placements. Never claim unrelated manual pins.
        for (const entry of catalog) {
          if (entry.threadId && affected(entry.scopeId) &&
              (state.linked.includes(entry.threadId) || state.linking?.includes(entry.threadId))) {
            (state.topicThreads ??= {})[entry.threadId] ??= entry.scopeId;
          }
        }
        await this.save(state);
      }
      const policy = topicPolicy(state, scope);
      const summary = '全群自动接入：' + (policy.group ? '开' : '关') +
        '。本话题：' + (policy.override === undefined ? '继承' : '单独设置') + (policy.enabled ? '（开）。' : '（关）。');
      if (action === 'unlink' || (action === 'reset' && !policy.enabled)) {
        let failed = 0;
        const ids = Object.entries(state.topicThreads ?? {}).filter(([, topic]) => affected(topic));
        // Even a failed cleanup must never leave a runnable placement retry behind.
        // topicThreads keeps the ownership needed by a later unlink attempt.
        state.linking = state.linking?.filter(id => !affected(state.topicThreads?.[id] ?? ''));
        await this.save(state);
        if (ids.length) await this.connect(async api => {
          for (const [id] of ids) {
            try {
              const thread = await api.read(id);
              if (thread.section && thread.section.id === placement(state, id)) await this.move(api, id, null);
              await this.forget(state, target, id);
            } catch { failed++; }
          }
        });
        return summary + (failed ? '部分展示未清理，请重试。' : '已保留原会话。');
      }
      if (!target.threadId) {
        if (title && policy.enabled && action === 'link') state.pending[sessionCatalogKey(target.identity)] = title;
        if (title && action === 'link') await this.save(state);
        return summary + (policy.enabled ? waiting : '本话题未建立会话。');
      }
      if (action !== 'status' && !policy.enabled) return summary;
      return summary + await this.applyLocked(state, action === 'status' ? 'status' : 'link', target, title);
    });
  }

  async apply(action: DesktopAction, target: DesktopTarget, title = ''): Promise<string> {
    return serialized(this.path, async () => this.applyLocked(await this.state(), action, target, title));
  }

  private async applyLocked(state: LinkState, action: DesktopAction, target: DesktopTarget, title: string) {
    const key = sessionCatalogKey(target.identity);
    const id = target.threadId;
    const pending = Object.hasOwn(state.pending, key);
    if (!id) {
      if (action === 'link') state.pending[key] = title;
      if (action === 'unlink') delete state.pending[key];
      if (action === 'link' || action === 'unlink') await this.save(state);
      return Object.hasOwn(state.pending, key) ? waiting : '没有需要接入的当前会话。';
    }
    const known = state.linked.includes(id);
    const topic = target.kind === 'topic' ? target.identity.scopeId : undefined;
    const policy = topic ? topicPolicy(state, topic) : undefined;
    const retry = state.linking?.includes(id);
    const stale = async () => target.isCurrent && !await target.isCurrent();
    if (action === 'observe') {
      if (known && !retry && !pending) return '';
      if (policy?.enabled === false) return '';
      if (!pending && !retry && !policy?.enabled) {
        if (target.kind !== 'dm' || state.ignored.includes(id)) return '';
        const preferences = await jsonOr(join(this.dir, 'desktop.json'), { autoLinkOwnerDm: false });
        if (preferences.autoLinkOwnerDm !== true) return '';
      }
    }
    if (action === 'unlink' && !known && !retry) {
      await this.forget(state, target, id);
      return '未接入。已取消等待，保留原会话。';
    }
    if (await stale()) return '当前会话已切换，请重新确认。';
    return this.connect(async api => {
      const thread = await api.read(id);
      const managed = placement(state, id);
      const placed = !!managed && thread.section?.id === managed && (known || retry);
      if (action === 'unlink') {
        if (placed) await this.move(api, id, null);
        await this.forget(state, target, id);
        return thread.section && !placed ? manual : '已解除桌面关联，保留原会话和工作区。';
      }
      if (await realpath(thread.cwd) !== target.identity.cwdRealpath) return mismatch;
      if (thread.section && !placed) return manual;
      if (action === 'status') {
        if (pending && !placed) return waiting;
        return (placed ? '已接入' : '未接入') + ' Codex 桌面端，工作目录一致。';
      }
      const prefs = await jsonOr<{ placement?: string }>(join(this.dir, 'desktop.json'), {});
      const pin = (placed || retry) ? managed === PINNED : prefs.placement === 'pinned';
      if (pin && !placed && !await api.hasSection(PINNED)) {
        throw new Error('Pinned desktop section unavailable');
      }
      if (!pin && (!state.section || (!placed && !await api.hasSection(state.section)))) {
        state.section = await api.createSection(this.botName);
        await this.save(state);
      }
      const destination = pin ? PINNED : state.section;
      if (!destination) throw new Error('Desktop section unavailable');
      const label = title || state.pending[key] || (target.kind === 'dm' ? '本人单聊' :
        (target.kind === 'topic' ? '话题 ' : '群聊 ') + id.slice(-6));
      if (await stale()) return '当前会话已切换，请重新确认。';
      if (!thread.name) await api.name(id, this.botName + ' · ' + label);
      // Persist intent before an RPC whose reply can be lost after the move commits.
      if (!placed) {
        if (!retry) {
          (state.linking ??= []).push(id);
          if (topic) (state.topicThreads ??= {})[id] = topic;
          state.managedPins = state.managedPins?.filter(t => t !== id);
          if (pin) (state.managedPins ??= []).push(id);
          await this.save(state);
        }
        await this.move(api, id, destination);
      }
      state.linking = state.linking?.filter(t => t !== id);
      if (await stale()) {
        if (!placed) {
          if ((await api.read(id)).section?.id === destination) await this.move(api, id, null);
          state.managedPins = state.managedPins?.filter(t => t !== id);
        }
        await this.save(state);
        return '当前会话已切换，请重新确认。';
      }
      if (!known) state.linked.push(id);
      if (topic) (state.topicThreads ??= {})[id] = topic;
      state.ignored = state.ignored.filter(t => t !== id);
      delete state.pending[key];
      const prior = state.ownerDm;
      // Keep the old DM pointer until cleanup succeeds. The persisted linking
      // intent lets a subsequent observation retry after a lost response.
      if (target.kind === 'dm' && prior && prior !== id && state.linked.includes(prior)) {
        const old = await api.read(prior);
        if (old.section && old.section.id === placement(state, prior)) await this.move(api, prior, null);
        state.managedPins = state.managedPins?.filter(t => t !== prior);
        state.linked = state.linked.filter(t => t !== prior);
      }
      if (target.kind === 'dm') state.ownerDm = id;
      await this.save(state);
      return '已接入 Codex 桌面端，工作目录一致。';
    });
  }

  private async forget(state: LinkState, target: DesktopTarget, id: string) {
    state.linked = state.linked.filter(t => t !== id);
    state.managedPins = state.managedPins?.filter(t => t !== id);
    state.linking = state.linking?.filter(t => t !== id);
    delete state.topicThreads?.[id];
    if (target.kind === 'dm' && !state.ignored.includes(id)) state.ignored.push(id);
    if (state.ownerDm === id) delete state.ownerDm;
    delete state.pending[sessionCatalogKey(target.identity)];
    await this.save(state);
  }

  private async move(api: DesktopApi, id: string, sectionId: string | null) {
    const current = (await api.read(id)).section?.id ?? null;
    if (current === sectionId) return;
    if (current !== (sectionId ? null : placement(await this.state(), id))) throw new Error('Desktop placement changed');
    await api.move(id, sectionId);
    if (((await api.read(id)).section?.id ?? null) !== sectionId) throw new Error('Desktop placement not confirmed');
  }
}
