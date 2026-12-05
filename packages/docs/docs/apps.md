---
title: Integrating an App
---

# Integrating Livrea into an App

An application integrates Livrea by defining the contract and security boundary between its own trusted code and untrusted theme code.

## What an App Provides

An app provides four things:

1. **Its types**, by augmenting `ThemeStore` (what selectors read) and `EventCatalog` (its events and their payloads):

   ```ts
   declare module 'livrea' {
     interface ThemeStore {
       site: { name: string };
     }
     interface EventCatalog {
       'rail:press': { category: { id: string; name: string } };
     }
   }
   ```

2. **Base classes** for its pages, with named slots and `static defaults`. These are the app's own default views turned into classes, so nothing of the existing app is thrown away and an empty subclass renders the default view as it is:

   ```tsx
   /** @jsxImportSource livrea */
   import { Component, hostComponent, slot, type Child, type Defaults } from 'livrea';

   export const Button = hostComponent<{ label: string; onPress: () => void }>('Button');

   export class HomePage extends Component {
     Header = slot(() => <h1>{this.store.site.name}</h1>);

     RailButton = slot(({ category }: { category: Category }) => (
       <Button label={category.name} onPress={() => this.raise('rail:press', { category })} />
     ));

     Rail = slot(({ children }: { children?: (categories: readonly Category[]) => Child }) => {
       const categories = this.store.categories;
       return <nav>{children ? children(categories) : categories.map((c) => <this.RailButton key={c.id} category={c} />)}</nav>;
     });

     static defaults: Defaults<HomePage> = {
       'rail:press': (page, event) => page.action('navigate', { category: event.category.id })
     };

     render() {
       return (
         <main>
           <this.Header />
           <this.Rail />
         </main>
       );
     }
   }
   ```

3. **App components (`hostComponent`)**: `hostComponent<Props>('Avatar')` declares an opaque component that only the host app can run (interactive buttons, media players, hardware controls, 3D avatars, QR generators). Themes place it in JSX and pass options; functions in its props are serialised as `{ $fn: id }` references that the host invokes via callback messages.

4. **The two ends of the channel**:
   - **In the sandbox** (`livrea/runtime`): `createRuntime({ pages, layout, events, state, helpers, post })` runs the theme. It receives `state`, `page`, `event`, and `invoke` messages, and posts `tree`, `answer`, `action`, `track`, and `error` messages (`src/protocol.ts`).
   - **In the app** (`livrea/host`): `new ThemeClient({ connect, policy, events, onAction, onTrack, answerTimeoutMs, maxRedirects })` is the app's end:
     - It checks everything the runtime sends (`sanitizeOps`, `sanitizeCss`). Only the elements (`SAFE_TAGS`), attributes, image addresses, CSS rules, and app components the `HostPolicy` allows reach the `HostTree` it maintains, unit by unit.
     - It sends the app's state, pages, and events, and waits briefly (`answerTimeoutMs`, 100 ms by default) for answers to cancellable events so a slow or broken theme can never stall the host app.
     - It hands the theme's actions to `onAction`, which validates their untrusted arguments before acting.
     - `connect` is the transport link: a direct call to `createRuntime` in the same thread (`connectInThread`), or a Web Worker's message channel.

---

## React Integration (`livrea/react`)

In React, `createThemeApp(config)` wires up the runtime, client, policy, store synchronisation, and event dispatching, returning a `ThemeProvider` and a `useTheme` hook.

One rule holds throughout: **`useApp()` is the only hook to write**, and everything else (`store`, `changes`, `actions`) is a plain function of what it returns.

```tsx
import { createThemeApp, read, ThemePage } from 'livrea/react';

export const { ThemeProvider, useTheme } = createThemeApp({
  theme: { pages: { home: HomePage } },
  events,                                     // the catalog: how each event behaves
  components: {                               // the app components, by name
    Button: ({ label, onPress }) => (
      <button type="button" onClick={read.callback(onPress)}>
        {read.text(label)}
      </button>
    )
  },
  allowUrl: (address) => address.startsWith('/'),

  // What the theme needs from the app, read with the app's hooks.
  useApp: () => ({ language: useLanguage(), navigate: useNavigate() }),

  // The store themes read. Plain data: the engine works out what changed.
  store: (app) => ({ session: { language: app.language } }),

  // Which changes of the app are events: return a payload to send one.
  changes: {
    language: (app, before) => (app.language !== before.language ? { language: app.language } : undefined)
  },

  // What themes may ask for; their arguments aren't trusted.
  actions: {
    async navigate(app, [target], theme) {
      const to = checkTarget(target);
      if (!(await theme.emit('before:navigate', { to }))) app.navigate(to);
    }
  }
});

// In your router or screen view:
<ThemeProvider>
  <ThemePage page="home" fallback={<OldHomeView />} />
</ThemeProvider>
```

### Key Runtime Behaviours

- **Unit-granular rendering (`remote-dom` pattern)**: Rendering is split into independent units—the layout, the page outlet, and each slot and component instance. Each unit runs in its own reactive effect in the runtime and subscribes independently via `useSyncExternalStore` on the host (`ThemeUnit`), so a change re-renders and transmits only the affected unit.
- **Three-tier fault isolation**:
  1. **Slot failure:** If an overridden slot throws, the runtime automatically falls back to its `.Base` slot and reports the error.
  2. **Page failure:** If a page fails to load or render, `ThemePage` renders its `fallback` prop instead, and recovers automatically when navigating to a working page.
  3. **Unresponsive runtime:** Cancellable events time out after `answerTimeoutMs` (100 ms by default), so a hung theme can never freeze the host application.
- **Checking untrusted props (`read`)**: App components receive the theme's props as plain data, with `{ $fn: id }` function references turned into safe callbacks (which strip DOM events or non-plain objects before invoking the theme). Use `read.text()`, `read.optionalText()`, `read.flag()`, `read.number()`, `read.oneOf()`, and `read.callback()` to validate each prop with a fallback.
- **Imperative events**: Events that aren't a change of state (e.g. a guest's first touch or idle timeout) go through `useTheme().emit(name, payload)`.
- **Lower-level control**: Apps that construct and manage their own `ThemeClient` instance directly can render it with `<ThemeClientProvider client={client} components={components}>`.

### Server Rendering (`livrea/server`)

The runtime has no DOM, so a server can run an in-thread theme once and render it into the page's HTML. The browser hydrates that HTML and its own runtime takes over. This works only for themes that run in the app's thread (`connectInThread`, the default). A server never runs a theme it doesn't trust, so a theme in a Worker always renders in the browser.

On the server, render the snapshot, pass it to `ThemeProvider`, and put it in the page as a JSON data block:

```tsx
import { renderThemeSnapshot, snapshotJson } from 'livrea/server';

const { snapshot, errors } = renderThemeSnapshot({
  theme, events,
  state: store(appStateForThisRequest),   // the same store() the app gives createThemeApp
  page: { name: 'home', params: {} }      // the page the browser shows first
});
errors.forEach(log);

const html = renderToString(
  <ThemeProvider snapshot={snapshot} nonce={nonce}>
    <ThemeRoot><ThemePage page="home" /></ThemeRoot>
  </ThemeProvider>
);
// In the page, next to that HTML:
// <script type="application/json" id="theme-snapshot">${snapshot ? snapshotJson(snapshot) : ''}</script>
```

In the browser, read the same snapshot back and hydrate:

```tsx
import { readThemeSnapshot } from 'livrea/react';

const snapshot = readThemeSnapshot(document.getElementById('theme-snapshot')?.textContent);
hydrateRoot(root, <ThemeProvider snapshot={snapshot} nonce={nonce}>…</ThemeProvider>);
```

- **One pass, no effects.** `renderThemeSnapshot` runs the theme once with the given state and page. `mount` and `leave` listeners don't run on the server, and actions and tracking are dropped. The browser's runtime runs them when it takes over.
- **Hydration.** The browser first renders the snapshot it was given, so its first render matches the server's HTML. Its runtime then starts with the app's state and replaces the snapshot. Elements that didn't change stay in place. Callbacks in the snapshot do nothing until then.
- **Failures.** If the layout or the page fails on the server, `snapshot` is `null`. The server then renders `pending`, as without a snapshot, and the browser renders the theme itself, showing the fallbacks if it fails there too.
- **Opt in per page.** Without a `snapshot`, nothing of the theme is rendered on the server. Pages whose content must never reach the server (private conversations, for example) render the provider without one and keep everything in the browser.
- **Nothing executable in the page.** The snapshot goes in a `type="application/json"` block, which a Content Security Policy doesn't block because it never runs. `snapshotJson` writes `<`, `>`, `&` and the line separators as `\u` escapes, so theme content, including content written by users, can't close the script element. The client checks the snapshot against the policy, like everything a runtime sends. Livrea's client sets no `innerHTML` and uses no `eval` or `new Function`.
- **Styles under a CSP.** The theme's CSS is rendered in `<style>` elements. Pass the page's nonce as `nonce` (on `ThemeProvider` or `ThemeClientProvider`) so a policy without `'unsafe-inline'` for styles accepts them, both in the server's HTML and those added later in the browser.
- **No caching.** Livrea caches nothing. A snapshot holds whatever the theme rendered from the state it was given, so cache a page only if that state is the same for everyone who receives it (a public page, for example), never a signed-in user's page.

---

## Security, Privacy & Capability Model

1. **Themes can narrow behaviour, never widen it:**
   Every action requested by a theme (`this.action('navigate', target)`) goes through the host's `actions` handlers. The host validates targets against user permissions, device roles, and allow-lists last. A theme can redirect a closed facility's button to an opening-hours page, but it can never navigate to a restricted route or bypass idle/session rules owned by the app.
2. **Redirect loop protection:**
   A listener on a cancellable event (such as `before:navigate`) may redirect once by calling `e.preventDefault()` and triggering an action (`this.action('navigate', …)`). Any further redirect in the same chain exceeds `maxRedirects` (1 by default) and is dropped.
3. **Privacy by opaque host components:**
   Events and store slices should carry states and IDs, never sensitive personal data, payment credentials, or raw user transcripts. When sensitive content must appear on screen (e.g. live voice captions or a checkout input), the app exposes an opaque `hostComponent` (`<Caption />`, `<PaymentTerminal />`): the theme controls where it sits in the layout without ever seeing the sensitive data inside it.
4. **Same code in-thread or in-sandbox:**
   When themes are written by third parties, the runtime runs in a dedicated Web Worker: no DOM, nothing of the app's to call, and the globals the app chooses taken away ([Running themes in a sandbox](./sandbox.md)). No hardening library is needed inside it, because the app trusts nothing the worker sends. When themes are written strictly in-house, `connectInThread` runs the exact same classes in the main thread with zero code changes.

---

## Headless Testing in Node

Because `livrea` and `livrea/runtime` never touch a DOM, themes and base pages can be tested in Node in milliseconds without spinning up a browser:

```ts
import { HostTree, SAFE_TAGS, sanitizeOps } from 'livrea/host';
import { createRuntime } from 'livrea/runtime';

const tree = new HostTree();
const runtime = createRuntime({
  pages: { home: MyHomeTheme },
  events: EVENTS,
  state: initialState,
  post: (msg) => {
    if (msg.kind === 'tree') tree.apply(sanitizeOps(msg.ops, policy, console.error));
  }
});

runtime.receive({ kind: 'page', name: 'home' });
runtime.receive({ kind: 'event', name: 'session:start', payload: {} });
```

Tests can send `page`, `state`, `event`, and `invoke` messages and assert directly on the resulting `HostTree` and emitted `action` messages (see [`test/harness.ts`](https://github.com/onyx-ac/livrea/blob/main/packages/livrea/test/harness.ts)).

---

## Theme Packages

Themes reach an app as packages, `<id>-<version>.livrea`, built with `livrea pack`. The app's server checks and stores them as data, and its worker loads them with `importTheme()`, providing the modules the theme was built without: see [Packaging](./packaging.md).
