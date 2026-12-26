import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createWebChatController, createWebChatSection, getWebChatBridge, initialWebChatState,
  supportedWebChatUrl, webChatChrome, WEB_CHAT_COPY, WEB_CHAT_HOME,
} from "../src/web-chat-client.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Native guest protocol fixture; it renders no DOM or React preview. */
function fixture({ acquire, appendError, load, timers = {} } = {}) {
  const handlers = new Map();
  const attributes = new Map();
  const calls = [];
  const released = [];
  let popup;
  let unsubscribed = 0;
  let removed = 0;
  let currentUrl = "about:blank";
  let canGoBack = false;
  let canGoForward = false;
  const view = {
    setAttribute: (key, value) => attributes.set(key, value),
    addEventListener: (name, handler) => handlers.set(name, handler),
    removeEventListener: (name, handler) => { if (handlers.get(name) === handler) handlers.delete(name); },
    remove: () => { removed += 1; },
    getURL: () => currentUrl,
    getTitle: () => "DeepSeek",
    canGoBack: () => canGoBack,
    canGoForward: () => canGoForward,
    loadURL: (url) => { calls.push(["loadURL", url]); currentUrl = url; return load?.(url) ?? Promise.resolve(); },
    goBack: () => calls.push(["goBack"]),
    goForward: () => calls.push(["goForward"]),
    reload: () => calls.push(["reload"]),
  };
  const bridge = {
    acquire: async (identity) => { calls.push(["acquire", identity]); return acquire ? acquire() : { lease: "lease-1", partition: "approved-memory-partition" }; },
    release: async (lease) => { released.push(lease); },
    onOpenRequested: (_lease, listener) => { popup = listener; return () => { unsubscribed += 1; popup = undefined; }; },
  };
  const states = [];
  const controller = createWebChatController({ bridge, createView: () => view, onState: (state) => states.push(state), ...timers });
  const container = { append: () => { if (appendError) throw appendError; calls.push(["append"]); } };
  return {
    controller, bridge, calls, released, attributes, handlers, states, container,
    fire: (name, event = {}) => handlers.get(name)?.(event),
    popup: (url) => popup?.(url),
    history: (back, forward) => { canGoBack = back; canGoForward = forward; },
    removed: () => removed,
    unsubscribed: () => unsubscribed,
  };
}

test("bridge detection requires the explicit supported desktop API", () => {
  const { bridge } = fixture();
  assert.equal(getWebChatBridge(undefined), undefined);
  assert.equal(getWebChatBridge({ protocolVersion: 2, browser: bridge }), undefined);
  assert.equal(getWebChatBridge({ protocolVersion: 1, browser: { acquire() {} } }), undefined);
  assert.equal(getWebChatBridge({ protocolVersion: 1, browser: bridge }), bridge);
});

test("navigation accepts only credential-free HTTP(S) URLs", () => {
  assert.equal(supportedWebChatUrl(WEB_CHAT_HOME), WEB_CHAT_HOME);
  assert.equal(supportedWebChatUrl("http://example.com"), "http://example.com/");
  for (const url of ["javascript:alert(1)", "file:///C:/private", "data:text/html,x", "https://user:pass@example.com", "not a URL", "dsh-app://app/"]) {
    assert.equal(supportedWebChatUrl(url), undefined);
  }
});

test("construction is lazy and mount uses only the host-approved lease and partition", async () => {
  const f = fixture();
  assert.deepEqual(f.calls, []);
  await f.controller.mount(f.container);
  assert.equal(f.attributes.get("name"), "lease-1");
  assert.equal(f.attributes.get("partition"), "approved-memory-partition");
  assert.equal(f.attributes.get("src"), "about:blank#lease-1");
  assert.equal(f.attributes.has("webpreferences"), false);
  assert.equal(f.attributes.has("disablewebsecurity"), false);
  assert.equal(f.calls.some(([name]) => name === "loadURL"), false);
  f.fire("dom-ready");
  assert.deepEqual(f.calls.at(-1), ["loadURL", WEB_CHAT_HOME]);
  f.fire("dom-ready");
  assert.equal(f.calls.filter(([name]) => name === "loadURL").length, 1);
  await f.controller.mount(f.container);
  assert.equal(f.calls.filter(([name]) => name === "acquire").length, 1);
  await f.controller.dispose();
});

test("closing while acquire is pending releases the late lease without creating a guest", async () => {
  const pending = deferred();
  const f = fixture({ acquire: () => pending.promise });
  const mounting = f.controller.mount(f.container);
  const closing = f.controller.dispose();
  await closing; // Unloading must not wait for an unanswered native IPC.
  pending.resolve({ lease: "late-lease", partition: "host-partition" });
  await Promise.all([mounting, closing]);
  assert.deepEqual(f.released, ["late-lease"]);
  assert.equal(f.calls.some(([name]) => name === "append"), false);
  assert.equal(f.attributes.size, 0);
});

test("startup timeout releases a late reservation and never mounts it", async () => {
  const pending = deferred();
  let expire;
  const f = fixture({
    acquire: () => pending.promise,
    timers: { setTimer: (callback) => { expire = callback; return 1; }, clearTimer() {} },
  });
  const mounting = f.controller.mount(f.container);
  expire();
  assert.equal(f.controller.getState().error.kind, "setup");
  pending.resolve({ lease: "timed-out-lease", partition: "host-partition" });
  await mounting;
  assert.equal(f.attributes.size, 0);
  assert.deepEqual(f.released, ["timed-out-lease"]);
  await f.controller.dispose();
});

test("startup timeout after attachment removes an unresponsive guest and its listeners", async () => {
  let expire;
  const f = fixture({ timers: { setTimer: (callback) => { expire = callback; return 1; }, clearTimer() {} } });
  await f.controller.mount(f.container);
  expire();
  assert.equal(f.controller.getState().error.kind, "setup");
  assert.equal(f.handlers.size, 0);
  assert.equal(f.removed(), 1);
  assert.deepEqual(f.released, ["lease-1"]);
  await f.controller.dispose();
});

test("disposal removes handlers, unsubscribes popups and releases exactly once", async () => {
  const f = fixture();
  await f.controller.mount(f.container);
  f.fire("dom-ready");
  const count = f.states.length;
  await Promise.all([f.controller.dispose(), f.controller.dispose()]);
  f.fire("did-finish-load");
  f.popup("https://example.com/");
  assert.equal(f.states.length, count);
  assert.equal(f.handlers.size, 0);
  assert.equal(f.unsubscribed(), 1);
  assert.equal(f.removed(), 1);
  assert.deepEqual(f.released, ["lease-1"]);
  assert.equal(f.controller.home(), false);
  assert.equal(f.controller.reload(), false);
});

test("failed attachment releases its reservation and exposes a recoverable error", async () => {
  const f = fixture({ appendError: new Error("attachment failed") });
  await f.controller.mount(f.container);
  assert.equal(f.controller.getState().error.kind, "setup");
  assert.deepEqual(f.released, ["lease-1"]);
  assert.equal(f.handlers.size, 0);
  assert.equal(f.unsubscribed(), 1);
  await f.controller.dispose();
  assert.deepEqual(f.released, ["lease-1"]);
});

test("an invalid host reservation never creates an unapproved guest", async () => {
  const f = fixture({ acquire: () => ({ lease: "invalid-lease" }) });
  await f.controller.mount(f.container);
  assert.equal(f.controller.getState().error.kind, "setup");
  assert.equal(f.attributes.size, 0);
  assert.deepEqual(f.released, ["invalid-lease"]);
  await f.controller.dispose();
});

test("native popup requests navigate inside this guest and reject unsafe schemes", async () => {
  const f = fixture();
  await f.controller.mount(f.container);
  f.fire("dom-ready");
  f.popup("https://chat.deepseek.com/a/chat/test");
  assert.deepEqual(f.calls.at(-1), ["loadURL", "https://chat.deepseek.com/a/chat/test"]);
  const length = f.calls.length;
  f.popup("file:///C:/private");
  f.popup("https://user:pass@example.com/");
  assert.equal(f.calls.length, length);
  await f.controller.dispose();
});

test("metadata and navigation controls follow native guest history", async () => {
  const f = fixture();
  await f.controller.mount(f.container);
  assert.equal(f.controller.back(), false);
  f.fire("dom-ready");
  f.history(true, false);
  f.fire("did-finish-load");
  assert.equal(f.controller.getState().title, "DeepSeek");
  assert.equal(f.controller.getState().status, "ready");
  assert.equal(f.controller.back(), true);
  assert.deepEqual(f.calls.at(-1), ["goBack"]);
  assert.equal(f.controller.forward(), false);
  f.history(false, true);
  f.fire("did-navigate");
  assert.equal(f.controller.forward(), true);
  assert.deepEqual(f.calls.at(-1), ["goForward"]);
  assert.equal(f.controller.reload(), true);
  assert.deepEqual(f.calls.at(-1), ["reload"]);
  await f.controller.dispose();
});

test("load failures survive stop-loading; subframe failures and aborts do not replace them", async () => {
  const f = fixture();
  await f.controller.mount(f.container);
  f.fire("dom-ready");
  f.fire("did-fail-load", { isMainFrame: true, errorCode: -105 });
  f.fire("did-stop-loading");
  assert.deepEqual(f.controller.getState().error, { kind: "load", code: -105 });
  f.fire("did-fail-load", { isMainFrame: false, errorCode: -2 });
  f.fire("did-fail-load", { isMainFrame: true, errorCode: -3 });
  assert.deepEqual(f.controller.getState().error, { kind: "load", code: -105 });
  f.controller.reload();
  f.fire("did-finish-load");
  assert.equal(f.controller.getState().error, null);
  f.fire("render-process-gone");
  assert.equal(f.controller.getState().error.kind, "crashed");
  await f.controller.dispose();
});

test("a superseded or disposed navigation cannot publish a late promise failure", async () => {
  const pending = deferred();
  let count = 0;
  const f = fixture({ load: () => (++count === 1 ? pending.promise : Promise.resolve()) });
  await f.controller.mount(f.container);
  f.fire("dom-ready");
  f.controller.navigate("https://chat.deepseek.com/a/chat/new");
  f.fire("did-finish-load");
  pending.reject(new Error("old request failed"));
  await Promise.resolve();
  assert.equal(f.controller.getState().error, null);
  await f.controller.dispose();
});

const t = (key) => key;
/** Element recorder: the same contract React receives, without a browser or React. */
function record(type, props, ...children) {
  return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined) };
}
function nodesByClass(node, className, found = []) {
  if (node === null || typeof node !== "object") return found;
  if (String(node.props?.className ?? "").split(" ").includes(className)) found.push(node);
  for (const child of node.children ?? []) nodesByClass(child, className, found);
  return found;
}
function nodesByType(node, type, found = []) {
  if (node === null || typeof node !== "object") return found;
  if (node.type === type) found.push(node);
  for (const child of node.children ?? []) nodesByType(child, type, found);
  return found;
}
function chromeTree(state, bridge) {
  const chrome = webChatChrome(state, bridge, t);
  const tree = createWebChatSection(record, t, { chrome, actions: {}, viewportRef: null });
  return { chrome, tree };
}
const readyPage = (url) => ({ ...initialWebChatState(), status: "ready", url, title: "DeepSeek" });

test("chrome stays one compact toolbar with no header, description or banner", () => {
  const { chrome, tree } = chromeTree(readyPage("https://chat.deepseek.com/a/chat/s/1"), { acquire() {}, release() {}, onOpenRequested() {} });
  assert.equal(nodesByClass(tree, "dsh-daily-web-toolbar").length, 1);
  assert.equal(nodesByClass(tree, "dsh-daily-web-note").length, 0);
  assert.equal(nodesByType(tree, "header").length, 0);
  assert.equal(nodesByType(tree, "h1").length, 0);
  assert.equal(nodesByType(tree, "aside").length, 0);
  assert.equal(nodesByType(tree, "button").length, 4);
  assert.equal(chrome.status, "");
  assert.equal(chrome.loginHint, "");
  assert.equal(chrome.unsupported, false);
});

test("sign-in page carries a one-line hint; other pages stay quiet", () => {
  const bridge = { acquire() {}, release() {}, onOpenRequested() {} };
  const signIn = chromeTree(readyPage("https://chat.deepseek.com/sign_in"), bridge);
  assert.equal(signIn.chrome.loginHint, "loginHint");
  const hint = nodesByClass(signIn.tree, "dsh-daily-web-hint");
  assert.equal(hint.length, 1);
  assert.equal(hint[0].props.title, "loginHintDetail");
  assert.equal(hint[0].children[0], "loginHint");
  assert.equal(chromeTree(readyPage("https://chat.deepseek.com/a/chat/s/1"), bridge).chrome.loginHint, "");
});

test("navigation availability follows the guest and loading shows status text", () => {
  const bridge = { acquire() {}, release() {}, onOpenRequested() {} };
  const ready = webChatChrome(readyPage(WEB_CHAT_HOME), bridge, t);
  assert.deepEqual(ready.tools.map((tool) => tool.disabled), [true, true, false]);
  assert.equal(ready.home.disabled, false);
  const loading = webChatChrome({ ...initialWebChatState(), status: "loading" }, bridge, t);
  assert.equal(loading.status, "loading");
  assert.equal(loading.tools[2].disabled, false);
  assert.equal(webChatChrome({ ...initialWebChatState(), status: "idle" }, bridge, t).tools[2].disabled, true);
});

test("missing desktop bridge disables every control and explains the limit", () => {
  const { chrome, tree } = chromeTree(readyPage(WEB_CHAT_HOME), undefined);
  assert.equal(chrome.unsupported, true);
  assert.equal(chrome.status, "");
  assert.equal(chrome.tools.every((tool) => tool.disabled), true);
  assert.equal(chrome.home.disabled, true);
  const strip = nodesByClass(tree, "dsh-daily-web-strip");
  assert.equal(strip.length, 1);
  assert.equal(strip[0].props.role, "status");
});

test("load failures render a compact alert with the code and one retry action", () => {
  const bridge = { acquire() {}, release() {}, onOpenRequested() {} };
  const state = { ...readyPage(WEB_CHAT_HOME), status: "error", error: { kind: "load", code: -105 } };
  const { chrome, tree } = chromeTree(state, bridge);
  assert.deepEqual(chrome.error, { kind: "load", code: "errorCode" });
  assert.equal(chrome.status, "");
  const strip = nodesByClass(tree, "dsh-daily-web-strip-error");
  assert.equal(strip.length, 1);
  assert.equal(strip[0].props.role, "alert");
  const actions = nodesByClass(tree, "dsh-daily-web-action");
  assert.equal(actions.length, 1);
  assert.equal(actions[0].children[0], "retry");
});

test("locale copy drops the old banner wording but keeps the login explanation", () => {
  for (const language of ["zh", "en"]) {
    const copy = WEB_CHAT_COPY[language];
    assert.equal(copy.note, undefined);
    assert.equal(copy.description, undefined);
    assert.equal(copy.dismiss, undefined);
    assert.equal(typeof copy.loginHint, "string");
    assert.equal(typeof copy.loginHintDetail, "string");
    assert.equal(typeof copy.home, "string");
  }
});
