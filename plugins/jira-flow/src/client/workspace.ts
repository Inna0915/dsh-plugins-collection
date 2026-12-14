import { currentBinding, openBoardTab } from './host.js';
import type { BoardHost } from './host.js';

export const BOARD_TAB_ID = 'dsh-jira-flow/kanban';
export const BOARD_TAB_KIND = 'jira-flow-kanban';

// Use the host's own tab inventory and navigation so reopening the board
// reveals its existing pane, including a pane restored after a reload.
export function openWorkspaceBoard(host: BoardHost, commit: (action: () => void) => void) {
  const binding = currentBinding(host);
  if (!binding?.key) {
    throw new Error('请先在工作区打开一个会话，再打开任务看板分栏。');
  }
  if (typeof host.sidebarRight?.openTab !== 'function') {
    throw new Error('当前 DSH 版本不支持右侧栏标签，无法打开任务看板');
  }
  commit(() => host.layout.selectPanel(null));
  openBoardTab(host, BOARD_TAB_KIND, binding);
}
