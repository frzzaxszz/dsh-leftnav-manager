/**
 * dsh-leftnav-manager — Node half.
 *
 * Intentionally inert. The plugin only touches the browser DOM (left sidebar
 * navigation rows), so the host side registers nothing. Keeping it empty is
 * deliberate: no services, no routes, no storage, nothing that a DSH upgrade
 * could invalidate.
 *
 * If you want to know whether the plugin is mounted, look for the console line
 * "[leftnav-manager] mounted" in the renderer devtools.
 */
export const name = 'dsh-leftnav-manager';

/** cordis plugin entry. */
export function apply(ctx) {
  // no-op: the client half does the work.
  void ctx;
}
