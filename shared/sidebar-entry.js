/*
 * Shared client-side sidebar registration helpers for DSH local plugins.
 *
 * Built plugins import this module through their bundler. The hand-written
 * single-file clients receive the same source inlined by
 * scripts/sync-sidebar-entry.mjs (between the @sidebar-entry markers). Either
 * way the shipped plugins remain independently installable and have no
 * runtime package dependency on each other.
 */

/**
 * Register a global main panel and its native sidebar nav row.
 * DSH 0.3's `sidebar.panellist` owns the row (icon, label, active state and
 * click), so plugins only provide the icon component and the panel body.
 */
export function dshRegisterMainPanel(ctx, { id, order, label, Icon, Panel }) {
  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: id, id, label }, Panel),
  );
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id, order, label },
      Icon,
    ),
  );
}

/**
 * Register a DSH 0.3 footer action (used by entries that are not built-in
 * global panels, such as the meal summary and the recents section).
 */
export function dshRegisterFooterAction(ctx, { id, order, label }, Component) {
  const options = { name: 'sidebar.footer.action', id, order };
  if (label !== undefined) options.label = label;
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(options, Component));
}
