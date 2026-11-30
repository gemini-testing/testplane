## Browser Commands Reference

Since Testplane is based on [WebdriverIO v8](https://webdriver.io/docs/api/), all the commands provided by WebdriverIO are available in it. But Testplane also has its own commands.

<!-- START doctoc generated TOC please keep comment here to allow auto update -->
<!-- DON'T EDIT THIS SECTION, INSTEAD RE-RUN doctoc TO UPDATE -->
### Contents

- [Browser commands](#browser-commands)
  - [clearSession](#clearsession)
  - [routeFromHAR](#routefromhar)
- [Element commands](#element-commands)
  - [moveCursorTo](#movecursorto)

<!-- END doctoc generated TOC please keep comment here to allow auto update -->

### Browser commands

#### clearSession

Browser command that clears session state (deletes cookies, clears local and session storages). For example:

```js
it('test', async ({ browser }) => {
    await browser.url('https://github.com/gemini-testing/testplane');

    (await browser.getCookies()).length; // 5
    await browser.execute(() => localStorage.length); // 2
    await browser.execute(() => sessionStorage.length); // 1

    await browser.clearSession();

    (await browser.getCookies()).length; // 0
    await browser.execute(() => localStorage.length); // 0
    await browser.execute(() => sessionStorage.length); // 0
});
```

#### routeFromHAR

In Chromium sessions with a Chrome DevTools Protocol connection, call `browser.routeFromHAR(path, options?)` before navigating. The path is relative to the working directory. Use a `.har` file with embedded response bodies, such as a HAR exported from Chrome DevTools or recorded by Playwright with `updateContent: 'embed'`.

```js
it('uses the recorded API responses', async ({ browser }) => {
    await browser.routeFromHAR('fixtures/call.har', {url: '**/api/**'});
    await browser.url('https://app.example.test/call');
});
```

- `url` accepts a glob or regular expression. HTTP requests outside that filter continue normally. By default all HTTP requests in the current tab are eligible.
- `notFound` defaults to `'abort'`. Use `'fallback'` to send requests with no matching HAR entry to the network.

Requests match the recorded URL, HTTP method, and request body. When several entries match, Testplane uses the one with the most matching request headers. Register one HAR per test. Testplane removes the replay when it releases the browser.

### Element commands

#### moveCursorTo

> This command is temporary and will be removed in the next major (`testplane@9.x`). Differs from the standard [moveTo](https://webdriver.io/docs/api/element/moveTo/) in that it moves the cursor relative to the top-left corner of the element (like it was in `hermione@7`).

Move the mouse by an offset of the specified element. If offset is not specified then mouse will be moved to the top-left corder of the element.

Usage:

```typescript
await browser.$(selector).moveCursorTo({ xOffset, yOffset });
```

Available parameters:

* **xOffset** (optional) `Number` – X offset to move to, relative to the top-left corner of the element;
* **yOffset** (optional) `Number` – Y offset to move to, relative to the top-left corner of the element.
