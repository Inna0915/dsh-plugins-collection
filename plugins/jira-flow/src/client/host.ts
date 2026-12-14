/**
 * The narrow DSH client surface this plugin depends on.
 *
 * Keep every access to DSH's Session binding and right-sidebar layout here so a
 * future host change only has one compatibility layer to update. Fields are
 * optional and checked at runtime: missing APIs degrade with an actionable
 * message instead of blanking the board entry.
 */

export interface Insertion {
  start: number;
  end: number;
  draftRev: number;
}

export interface InputActions {
  captureInsertion(): Insertion;
  insertText(text: string, span: Insertion): boolean;
  addAttachments(ids: string[]): boolean;
  persistDraft(): void;
}

export interface ConversationDrafts {
  createDrafts(sessionId: string, files: File[]): { id: string }[];
  releaseDraftAttachments(attachments: { id: string }[]): void;
}

export interface SessionBinding {
  key?: string;
  ctx?: { get(name: 'conversation'): ConversationDrafts | undefined };
  props: { inputActions?: InputActions };
}

export interface SnapshotSource<T> {
  getSnapshot(): T;
  subscribe?(listener: () => void): () => void;
}

export interface SidebarOpenTab {
  sessionId: string;
  tabId: string;
  kind: string;
}

export interface SidebarRightHost {
  mounted?: SnapshotSource<string | undefined>;
  openTabs?: SnapshotSource<SidebarOpenTab[]>;
  openTab?(kind: string, options?: { preferNewPane?: boolean }): void;
  focus?(tabId: string): void;
  isExpanded?(): boolean;
  toggleExpanded?(): void;
}

export interface BoardHost {
  layout: { selectPanel(id: string | null): void };
  uiSession?: { adapter?: { current?: SnapshotSource<SessionBinding> } };
  sidebarRight?: SidebarRightHost;
}

export interface ComposerHost {
  layout: { selectPanel(id: string | null): void };
  uiSession?: { adapter?: { current?: SnapshotSource<SessionBinding> } };
}

/** Current Session binding. DSH 0.3 exposes it through uiSession.adapter.current. */
export function currentBinding(host: ComposerHost | BoardHost | undefined): SessionBinding | undefined {
  try {
    return host?.uiSession?.adapter?.current?.getSnapshot?.();
  } catch {
    return undefined;
  }
}

/**
 * Open (or reveal) a right-sidebar tab for the session the host says is on
 * screen. `mounted` is still used when present; a host that dropped that
 * snapshot falls back to the current Session id instead of failing outright.
 */
export function openBoardTab(host: BoardHost, kind: string, binding: SessionBinding) {
  const sidebar = host.sidebarRight;
  if (sidebar === undefined || typeof sidebar.openTab !== 'function') {
    throw new Error('当前 DSH 版本不支持右侧栏标签，无法打开任务看板');
  }
  const mounted = sidebar.mounted?.getSnapshot?.();
  const sessionId = mounted ?? binding.key;
  if (!sessionId) throw new Error('会话工作区尚未就绪，请稍后重试。');
  const existing = sidebar.openTabs?.getSnapshot?.().find(
    (tab) => tab.sessionId === sessionId && tab.kind === kind,
  );
  if (existing !== undefined) {
    if (sidebar.isExpanded?.() === false) sidebar.toggleExpanded?.();
    sidebar.focus?.(existing.tabId);
  } else {
    sidebar.openTab(kind, { preferNewPane: true });
  }
}
