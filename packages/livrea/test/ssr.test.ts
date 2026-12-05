// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { css, on } from '../src/index.js';
import { readThemeSnapshot, ThemeClient } from '../src/host.js';
import { createThemeApp, read, ThemePage, ThemeRoot, type HostComponents } from '../src/react.js';
import type { ThemeSource } from '../src/runtime.js';
import { renderThemeSnapshot, snapshotJson, type ThemeSnapshot } from '../src/server.js';
import { HomePage } from './base.js';
import { AvatarFrame, BrokenFrame } from './frame.js';
import { EVENTS, POLICY, STATE } from './harness.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The line and paragraph separators, which JSON allows in strings and old script parsers took for line ends. */
const SEPARATORS = String.fromCharCode(0x2028, 0x2029);

/** What theme code did, wherever it ran. */
const seen: string[] = [];

class Home extends HomePage {
  styles = css`main { color: navy; }`;
  listeners = {
    shown: on('mount', () => {
      seen.push('mount');
      this.track('home shown');
    })
  };
}

const theme: ThemeSource = { pages: { home: Home }, layout: AvatarFrame };

const components: HostComponents = {
  Button: ({ label, onPress }) => createElement('button', { type: 'button', onClick: read.callback(onPress) }, read.text(label)),
  Avatar: () => createElement('div', { className: 'avatar' })
};

const navigations: unknown[] = [];
const tracked: string[] = [];

const kiosk = createThemeApp({
  theme,
  events: EVENTS!,
  components,
  allowUrl: POLICY.url,
  useApp: () => STATE,
  store: (state) => state,
  actions: { navigate: (_, [target]) => void navigations.push(target) },
  onTrack: (name) => void tracked.push(name)
});

/** The app as both the server and the browser render it. */
function page(snapshot: ThemeSnapshot | null, nonce?: string): ReactNode {
  return createElement(
    kiosk.ThemeProvider,
    { snapshot, nonce },
    createElement(ThemeRoot, { pending: createElement('p', null, 'splash') }, createElement(ThemePage, { page: 'home' }))
  );
}

afterEach(() => {
  seen.length = 0;
  navigations.length = 0;
  tracked.length = 0;
  document.body.innerHTML = '';
});

describe('renderThemeSnapshot', () => {
  it('renders the layout and the page in one pass, without running mount listeners', () => {
    const { snapshot, errors } = renderThemeSnapshot({ theme, events: EVENTS!, state: STATE, page: { name: 'home' } });
    expect(errors).toEqual([]);
    expect(snapshot).not.toBeNull();
    const ops = snapshot!.ops.map((op) => op.op);
    expect(ops).toContain('root');
    expect(ops).toContain('outlet');
    expect(ops).toContain('styles');
    expect(JSON.stringify(snapshot)).toContain('Grand');
    // Nothing was on screen: a server render has no effects.
    expect(seen).toEqual([]);
  });

  it('gives no snapshot when the layout fails, so the browser renders it and shows the fallbacks', () => {
    const { snapshot, errors } = renderThemeSnapshot({ theme: { pages: { home: Home }, layout: BrokenFrame }, events: EVENTS!, state: STATE, page: { name: 'home' } });
    expect(snapshot).toBeNull();
    expect(errors.map((error) => error.where)).toContain('layout');
  });

  it('gives no snapshot for a page the theme doesn’t have', () => {
    expect(renderThemeSnapshot({ theme, events: EVENTS!, state: STATE, page: { name: 'nowhere' } }).snapshot).toBeNull();
  });
});

describe('snapshotJson', () => {
  it('escapes what could end the script element, and reads back the same', () => {
    const hostile = { ...STATE, site: { name: `</script><script>alert(1)</script><!-- & ${SEPARATORS}` } };
    const { snapshot } = renderThemeSnapshot({ theme, events: EVENTS!, state: hostile, page: { name: 'home' } });
    const json = snapshotJson(snapshot!);
    expect(json).not.toMatch(new RegExp(`[<>&${SEPARATORS}]`));
    expect(readThemeSnapshot(json)).toEqual(snapshot);
  });

  it('reads nothing from what isn’t a snapshot', () => {
    expect(readThemeSnapshot(null)).toBeNull();
    expect(readThemeSnapshot('not json')).toBeNull();
    expect(readThemeSnapshot('{"ops":[]}')).toBeNull();
    expect(readThemeSnapshot('{"format":"livrea-snapshot@1","ops":{}}')).toBeNull();
  });
});

describe('server rendering', () => {
  const snapshot = () => renderThemeSnapshot({ theme, events: EVENTS!, state: STATE, page: { name: 'home' } }).snapshot;

  it('renders the theme into the server’s HTML, the page once, styles with the nonce', () => {
    const html = renderToString(page(snapshot(), 'r4nd0m'));
    expect(html).toContain('<div class="frame"><div class="avatar"></div><main><h1>Grand</h1>');
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html).toMatch(/<style data-theme-styles="[^"]+" nonce="r4nd0m">main \{ color: navy; \}<\/style>/);
    expect(html).not.toContain('splash');
    expect(html).not.toContain('<script');
  });

  it('renders only `pending` without a snapshot, so a page can stay in the browser', () => {
    expect(renderToString(page(null))).toBe('<p>splash</p>');
  });

  it('hydrates without a mismatch, keeps the server’s elements, and hands over to the browser’s runtime', async () => {
    // As a page carries it: the HTML, and the snapshot in a JSON data block.
    const container = document.createElement('div');
    container.innerHTML = renderToString(page(snapshot()));
    document.body.append(container);
    const fromPage = readThemeSnapshot(snapshotJson(snapshot()!));
    const heading = container.querySelector('h1');

    const problems: unknown[] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args) => void problems.push(args));
    try {
      await act(async () => {
        hydrateRoot(container, page(fromPage), { onRecoverableError: (error) => void problems.push(error) });
      });
    } finally {
      consoleError.mockRestore();
    }
    expect(problems).toEqual([]);
    expect(container.querySelector('h1')).toBe(heading);
    expect(heading!.textContent).toBe('Grand');

    // The browser's runtime runs what the server didn't, and the theme's callbacks now reach it.
    expect(seen).toEqual(['mount']);
    expect(tracked).toEqual(['home shown']);
    await act(async () => container.querySelector('button')!.click());
    expect(navigations).toEqual([{ category: 'spa' }]);
  });
});

describe('a ThemeClient with a snapshot', () => {
  it('shows it before connecting, checked, and ignores its callbacks until the runtime’s tree replaces it', () => {
    const { snapshot } = renderThemeSnapshot({ theme, events: EVENTS!, state: STATE, page: { name: 'home' } });
    const sent: unknown[] = [];
    const tampered = { ...snapshot!, ops: [...snapshot!.ops, { op: 'set', id: 'x', tree: [{ t: 'e', tag: 'script', props: {}, c: [] }] }] } as ThemeSnapshot;
    const client = new ThemeClient({
      connect: () => ({ send: (message) => void sent.push(message) }),
      policy: POLICY,
      events: EVENTS!,
      onAction: () => {},
      lazy: true,
      snapshot: tampered
    });
    expect(client.tree.root).not.toBeNull();
    expect(client.tree.unit('x')).toEqual([]);
    expect(client.hasFailed('tree')).toBe(true);
    client.open();
    client.invoke(1, []);
    expect(sent).toEqual([]);
    client.close();
  });
});
