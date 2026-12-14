/** Shared DSH client sidebar helpers, imported by built plugins at build time. */

export interface DshSidebarPanelSpec {
  id: string;
  order: number;
  label: string;
  Icon: unknown;
  Panel: unknown;
}

export interface DshSidebarFooterActionSpec {
  id: string;
  order: number;
  label?: string | (() => string);
}

export function dshRegisterMainPanel(ctx: unknown, spec: DshSidebarPanelSpec): void;
export function dshRegisterFooterAction(
  ctx: unknown,
  spec: DshSidebarFooterActionSpec,
  Component: unknown,
): void;
