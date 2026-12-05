/**
 * Server rendering for themes that run in the app's own thread (first-party
 * themes). The runtime has no DOM, so a server can run it once and get the
 * theme's first tree as data: the snapshot. The app's own server render turns
 * it into HTML (ThemeProvider's `snapshot`), puts it in the page as a JSON data
 * block, and the browser's runtime takes over from it.
 *
 * Themes that run in a Worker (other authors' themes) are not run here: a
 * server never runs code it doesn't trust. Those keep rendering in the browser.
 *
 * Nothing here caches. A snapshot is built from the state it is given, so
 * whatever caches the page must vary by everything in that state.
 */
import type { EventInfo } from './events.js';
import { SNAPSHOT_FORMAT, type ThemeSnapshot, type TreeOp } from './protocol.js';
import { createRuntime, type PageShown, type ThemeSource } from './runtime.js';
export { SNAPSHOT_FORMAT, type ThemeSnapshot } from './protocol.js';

export interface SnapshotOptions {
  readonly theme: ThemeSource;
  /** The app's event catalog. */
  readonly events: Readonly<Record<string, EventInfo>>;
  /** The theme's store, as the app's `store()` builds it for this request. */
  readonly state: object;
  /** The page the browser will show first, with its parameters; null for the layout alone. */
  readonly page: PageShown | null;
}

export interface SnapshotResult {
  /** Null when the layout or the page failed: the browser renders the theme itself, and shows the fallbacks if it fails there too. */
  readonly snapshot: ThemeSnapshot | null;
  /** What the theme reported while rendering, for the server's logs. */
  readonly errors: readonly { readonly where: string; readonly message: string }[];
}

/** What may not appear as-is in a script element: `<`, `>` and `&`, and the two line separators old parsers took for line ends. */
const UNSAFE_IN_SCRIPT = new RegExp('[<>&\u2028\u2029]', 'g');

/** Failures after which the browser shows a fallback in place of what was rendered. */
const FALLBACK_FAILURES = new Set(['layout', 'page']);

/**
 * Renders a theme once and returns its first tree. `mount` and `leave`
 * listeners don't run (nothing is on screen), and actions and tracking the
 * theme asks for are dropped: a server render has no effects.
 */
export function renderThemeSnapshot({ theme, events, state, page }: SnapshotOptions): SnapshotResult {
  const ops: TreeOp[] = [];
  const errors: { where: string; message: string }[] = [];
  let rendering = true;
  const runtime = createRuntime({
    pages: theme.pages,
    layout: theme.layout,
    settings: theme.settings,
    blocks: theme.blocks,
    events,
    state,
    page,
    snapshot: true,
    post(message) {
      if (!rendering) return;
      if (message.kind === 'tree') ops.push(...message.ops);
      else if (message.kind === 'error') errors.push({ where: message.where, message: message.message });
    }
  });
  rendering = false;
  runtime.dispose();
  const failed = errors.some((error) => FALLBACK_FAILURES.has(error.where));
  return { snapshot: failed ? null : { format: SNAPSHOT_FORMAT, ops }, errors };
}

/**
 * The snapshot as JSON for a `<script type="application/json">` data block,
 * which a Content Security Policy doesn't block because it never runs. Theme
 * content may come from users: `<`, `>` and `&` are written as \u escapes, so
 * no text in it can close the script element (`</script>`) or open a comment.
 */
export function snapshotJson(snapshot: ThemeSnapshot): string {
  return JSON.stringify(snapshot).replace(UNSAFE_IN_SCRIPT, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
