/** Independent official-web chat panel; it never creates an Agent or model request. */
export const WEB_CHAT_PANEL_ID = "daily-deepseek-web-chat";
export const WEB_CHAT_HOME = "https://chat.deepseek.com/";
const STORAGE_IDENTITY = "plugin:daily-workspace:deepseek-web-chat";
const LOCALE = "dailyWorkspace.webChat";
const SIGN_IN_PAGE = /\/sign_in(?:[/?#]|$)/;

export function supportedWebChatUrl(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function getWebChatBridge(carrier) {
  const bridge = carrier?.protocolVersion === 1 ? carrier.browser : undefined;
  return bridge && ["acquire", "release", "onOpenRequested"].every((key) => typeof bridge[key] === "function")
    ? bridge
    : undefined;
}

export function initialWebChatState() {
  return { status: "idle", url: WEB_CHAT_HOME, title: "", canGoBack: false, canGoForward: false, error: null };
}

/**
 * Own one native guest lease, independently of React rendering.
 * createView is an injected native-element factory, also permitting lifecycle-only tests.
 */
export function createWebChatController({
  bridge, createView, onState = () => {}, onCleanupError = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let state = initialWebChatState();
  let disposed = false;
  let view;
  let lease;
  let ready = false;
  let started = false;
  let mountPromise;
  let disposal;
  let navigation = 0;
  let unsubscribeOpen;
  let startupTimer;
  let startupExpired = false;
  const listeners = [];

  const stopStartupTimer = () => {
    if (startupTimer !== undefined) clearTimer(startupTimer);
    startupTimer = undefined;
  };
  const reportCleanup = (error) => {
    try { onCleanupError(error); } catch { /* Diagnostics never block guest teardown. */ }
  };

  const publish = (patch) => {
    if (disposed) return;
    state = { ...state, ...patch };
    onState(state);
  };
  const fail = (kind, code) => publish({ status: "error", error: { kind, ...(Number.isInteger(code) ? { code } : {}) } });
  const observe = (patch = {}) => {
    if (disposed || !view || !ready) return;
    try {
      const url = supportedWebChatUrl(view.getURL());
      if (!url) return;
      publish({
        url,
        title: String(view.getTitle() || "").slice(0, 250),
        canGoBack: view.canGoBack(),
        canGoForward: view.canGoForward(),
        ...patch,
      });
    } catch {
      // A guest can disappear between its native event and this metadata read.
    }
  };
  const listen = (event, callback) => {
    view.addEventListener(event, callback);
    listeners.push([event, callback]);
  };
  const release = async () => {
    const owned = lease;
    lease = undefined;
    if (owned === undefined) return;
    try { await bridge.release(owned); } catch (error) { reportCleanup(error); }
  };
  const removeView = () => {
    try { unsubscribeOpen?.(); } catch (error) { reportCleanup(error); }
    unsubscribeOpen = undefined;
    if (view) {
      for (const [event, callback] of listeners.splice(0)) {
        try { view.removeEventListener(event, callback); } catch (error) { reportCleanup(error); }
      }
      try { view.remove(); } catch (error) { reportCleanup(error); }
      view = undefined;
    }
    ready = false;
  };
  const navigate = (value) => {
    const url = supportedWebChatUrl(value);
    if (!url || disposed || !view || !ready) return false;
    const generation = ++navigation;
    publish({ status: "loading", error: null });
    try {
      Promise.resolve(view.loadURL(url)).catch((error) => {
        if (!disposed && generation === navigation && error?.code !== "ERR_ABORTED" && error?.errno !== -3) fail("load", error?.errno);
      });
    } catch {
      fail("load");
    }
    return true;
  };
  const runNavigation = (method, permitted = true) => {
    if (!permitted || disposed || !view || !ready) return false;
    ++navigation;
    publish({ status: "loading", error: null });
    try { view[method](); } catch { fail("load"); }
    return true;
  };

  const controller = {
    getState: () => state,
    mount(container) {
      if (disposed) return Promise.resolve();
      if (mountPromise) return mountPromise;
      publish({ status: "loading" });
      startupTimer = setTimer(() => {
        startupTimer = undefined;
        startupExpired = true;
        removeView();
        void release();
        fail("setup");
      }, 15000);
      mountPromise = (async () => {
        try {
          const reservation = await bridge.acquire(STORAGE_IDENTITY);
          if (typeof reservation?.lease === "string" && reservation.lease) lease = reservation.lease;
          if (!lease || typeof reservation?.partition !== "string" || !reservation.partition) throw new Error("Invalid browser reservation");
          if (disposed || startupExpired) { await release(); return; }
          view = createView();
          view.className = "dsh-daily-web-guest";
          view.setAttribute("name", lease);
          view.setAttribute("partition", reservation.partition);
          view.setAttribute("allowpopups", "");
          view.setAttribute("src", `about:blank#${lease}`);
          unsubscribeOpen = bridge.onOpenRequested(lease, (url) => navigate(url));
          listen("dom-ready", () => {
            if (disposed) return;
            ready = true;
            if (!started) { stopStartupTimer(); started = true; navigate(WEB_CHAT_HOME); }
            else observe();
          });
          listen("did-start-navigation", (event) => {
            if (event.isMainFrame !== false && supportedWebChatUrl(event.url)) publish({ status: "loading", error: null });
          });
          listen("did-navigate", () => observe());
          listen("did-navigate-in-page", (event) => { if (event.isMainFrame !== false) observe({ status: "ready", error: null }); });
          listen("page-title-updated", () => observe());
          listen("did-finish-load", () => observe({ status: "ready", error: null }));
          listen("did-stop-loading", () => { if (state.error === null) observe({ status: "ready" }); });
          listen("did-fail-load", (event) => {
            if (event.isMainFrame !== false && event.errorCode !== -3) fail("load", event.errorCode);
          });
          listen("render-process-gone", () => fail("crashed"));
          container.append(view);
        } catch {
          stopStartupTimer();
          removeView();
          await release();
          fail("setup");
        }
      })();
      return mountPromise;
    },
    home: () => navigate(WEB_CHAT_HOME),
    navigate,
    back: () => runNavigation("goBack", state.canGoBack),
    forward: () => runNavigation("goForward", state.canGoForward),
    reload: () => runNavigation("reload"),
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      ++navigation;
      stopStartupTimer();
      removeView();
      // Do not block plugin unload on an unanswered IPC. A late acquire above
      // observes disposed and releases its returned lease without mounting.
      disposal = release();
      return disposal;
    },
  };
  return controller;
}

const COPY = {
  zh: {
    title: "网页聊天",
    home: "官网首页", back: "后退", forward: "前进", reload: "刷新", retry: "重新加载",
    loginHint: "登录仅本次运行有效",
    loginHintDetail: "官网登录状态只保留到本次 DSH 运行。DSH 桌面为内嵌网页分配的是进程内临时分区，Cookie 与网页存储不写入磁盘，插件无法保留登录，重启 DSH 后需要重新登录。",
    loading: "正在打开官网…", idle: "正在准备…",
    unsupported: "此页面需要 DSH 桌面内置浏览器。当前环境没有提供可用的浏览器接口。",
    setup: "浏览器暂时无法启动，请重新加载。",
    load: "网页加载失败，请检查网络后重新加载。",
    crashed: "网页进程已退出，请重新加载。",
    address: "当前网页地址", errorCode: "错误代码：{code}",
  },
  en: {
    title: "DeepSeek web chat",
    home: "Official home", back: "Back", forward: "Forward", reload: "Reload", retry: "Reload page",
    loginHint: "Sign-in lasts this run only",
    loginHintDetail: "The website sign-in lasts until DSH exits. The DSH desktop assigns embedded pages an in-process temporary partition, so cookies and web storage are never written to disk and this plugin cannot keep the sign-in. Sign in again after restarting DSH.",
    loading: "Opening the official website…", idle: "Preparing…",
    unsupported: "This page requires the DSH desktop browser. No supported browser interface is available in this environment.",
    setup: "The browser could not start. Reload to try again.",
    load: "The website could not load. Check your connection and reload.",
    crashed: "The website process exited. Reload to try again.",
    address: "Current website address", errorCode: "Error code: {code}",
  },
};

/** Locale copy is exported so UI contracts stay testable without a browser. */
export const WEB_CHAT_COPY = COPY;

/**
 * Describe the compact chrome: navigation availability, page identity, status,
 * the sign-in-only hint and error details. Pure, so tests need no DOM or React.
 */
export function webChatChrome(state, bridge, t) {
  const available = Boolean(bridge);
  const error = state.error
    ? {
        kind: t(state.error.kind),
        code: Number.isInteger(state.error.code) ? t("errorCode", { code: state.error.code }) : "",
      }
    : null;
  const busy = state.status === "loading" || state.status === "idle";
  return {
    tools: [
      { key: "back", label: t("back"), disabled: !available || !state.canGoBack },
      { key: "forward", label: t("forward"), disabled: !available || !state.canGoForward },
      { key: "reload", label: t("reload"), disabled: !available || state.status === "idle" },
    ],
    home: { key: "home", label: t("home"), disabled: !available || state.status === "idle" },
    title: state.title || t("title"),
    url: state.url,
    // Ready and error states carry their own signal (page content, error strip).
    status: !available || error || !busy ? "" : t(state.status),
    loginHint: available && SIGN_IN_PAGE.test(state.url) ? t("loginHint") : "",
    error,
    unsupported: !available,
  };
}

const ICON_PATHS = {
  back: ["M14.5 5 8 12l6.5 7"],
  forward: ["M9.5 5 16 12l-6.5 7"],
  reload: ["M20 12a8 8 0 1 1-2.5-5.8", "M20 4.5V10h-5.5"],
  home: ["M4 11 12 4l8 7", "M6.5 10.5V20h11v-9.5"],
};

function icon(h, name) {
  return h("svg", {
    width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
  }, ICON_PATHS[name].map((d, index) => h("path", { key: index, d })));
}

const STYLE = `
.dsh-daily-web{height:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.dsh-daily-web-toolbar{display:flex;align-items:center;gap:2px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);min-height:41px;flex:none}
.dsh-daily-web-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dsh-daily-web-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-daily-web-icon:disabled{color:var(--dsw-alias-label-quaternary);cursor:default}
.dsh-daily-web-icon:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dsh-daily-web-location{display:flex;align-items:baseline;gap:8px;flex:1;min-width:0;margin:0 8px;overflow:hidden}
.dsh-daily-web-title{font-size:13px;line-height:18px;font-weight:500;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:none}
.dsh-daily-web-address{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-daily-web-hint{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);padding-left:10px;border-left:1px solid var(--dsw-alias-border-l2);white-space:nowrap;flex:none}
.dsh-daily-web-status{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;flex:none;margin-left:4px}
.dsh-daily-web-strip{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);flex:none}
.dsh-daily-web-strip p{margin:0;min-width:0}
.dsh-daily-web-strip-error{color:var(--dsw-alias-state-error-primary)}
.dsh-daily-web-code{color:var(--dsw-alias-label-tertiary)}
.dsh-daily-web-action{font:inherit;font-size:12px;line-height:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);padding:3px 10px;cursor:pointer;flex:none}
.dsh-daily-web-action:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-daily-web-action:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dsh-daily-web-viewport{min-height:0;flex:1;display:flex;overflow:hidden}
.dsh-daily-web-guest{display:flex;flex:1;width:100%;height:100%;min-width:0;min-height:0;border:0;-webkit-app-region:no-drag}
@media (max-width:720px){.dsh-daily-web-title{display:none}.dsh-daily-web-hint{display:none}}
`;

/**
 * Pure element factory for one panel mount; the caller owns hooks and the
 * controller. Kept separate so the chrome contract is testable with a stub `h`.
 */
export function createWebChatSection(h, t, { chrome, actions, viewportRef }) {
  const iconButton = ({ key, label, disabled }) => h("button", {
    key, type: "button", className: "dsh-daily-web-icon", onClick: actions[key],
    disabled, title: label, "aria-label": label,
  }, icon(h, key));
  return h("section", { className: "dsh-daily-web", "aria-label": t("title") },
    h("style", null, STYLE),
    h("div", { className: "dsh-daily-web-toolbar", role: "toolbar", "aria-label": t("title") },
      chrome.tools.map(iconButton),
      h("div", { className: "dsh-daily-web-location" },
        h("span", { className: "dsh-daily-web-title", title: chrome.title }, chrome.title),
        h("span", { className: "dsh-daily-web-address", title: chrome.url, "aria-label": t("address") }, chrome.url)),
      chrome.loginHint
        ? h("span", { className: "dsh-daily-web-hint", title: t("loginHintDetail") }, chrome.loginHint)
        : null,
      h("span", { className: "dsh-daily-web-status", role: "status", "aria-live": "polite" }, chrome.status),
      iconButton(chrome.home)),
    chrome.unsupported
      ? h("div", { className: "dsh-daily-web-strip", role: "status" }, h("p", null, t("unsupported")))
      : null,
    chrome.error
      ? h("div", { className: "dsh-daily-web-strip dsh-daily-web-strip-error", role: "alert" },
          h("p", null, chrome.error.kind,
            chrome.error.code ? h("span", { className: "dsh-daily-web-code" }, " · ", chrome.error.code) : null),
          h("button", { type: "button", className: "dsh-daily-web-action", onClick: actions.retry }, t("retry")))
      : null,
    h("div", { className: "dsh-daily-web-viewport", ref: viewportRef }));
}

/** Registers a global page and sidebar entry. React is supplied by the host module table. */
export function registerWebChat(ctx, React) {
  const h = React.createElement;
  const controllers = new Set();
  ctx.effect(() => ctx.locale.register(LOCALE, COPY), "daily-workspace: web chat locale");
  const t = ctx.locale.bind(LOCALE);
  ctx.effect(() => async () => {
    await Promise.all([...controllers].map((controller) => controller.dispose()));
    controllers.clear();
  }, "daily-workspace: web chat guests");

  function Globe() {
    return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, "aria-hidden": true },
      h("circle", { cx: 12, cy: 12, r: 9 }),
      h("path", { d: "M3 12h18M12 3c3 3 4 6 4 9s-1 6-4 9c-3-3-4-6-4-9s1-6 4-9Z" }));
  }

  function WebChatPanel() {
    const viewport = React.useRef(null);
    const controller = React.useRef(null);
    const [state, setState] = React.useState(initialWebChatState);
    const [attempt, setAttempt] = React.useState(0);
    const [, setLocaleRevision] = React.useState(0);
    const bridge = getWebChatBridge(globalThis.dshDesktop);
    React.useEffect(() => ctx.locale.subscribe(() => setLocaleRevision((value) => value + 1)), []);
    React.useEffect(() => {
      if (!bridge || !viewport.current) return undefined;
      let active = true;
      const owned = createWebChatController({
        bridge,
        createView: () => document.createElement("webview"),
        onState: (next) => { if (active) setState(next); },
        onCleanupError: (error) => ctx.logger?.warn("daily-workspace: browser lease cleanup failed", error),
      });
      controller.current = owned;
      controllers.add(owned);
      void owned.mount(viewport.current);
      return () => {
        active = false;
        if (controller.current === owned) controller.current = null;
        void owned.dispose().finally(() => controllers.delete(owned));
      };
    }, [bridge, attempt]);
    const actions = {
      back: () => controller.current?.back(),
      forward: () => controller.current?.forward(),
      reload: () => controller.current?.reload(),
      home: () => controller.current?.home(),
      retry: () => { setState(initialWebChatState()); setAttempt((value) => value + 1); },
    };
    return createWebChatSection(h, t, {
      chrome: webChatChrome(state, bridge, t), actions, viewportRef: viewport,
    });
  }

  ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
    name: "sidebar.panellist", id: WEB_CHAT_PANEL_ID, order: 35, label: () => t("title"),
  }, Globe)), "daily-workspace: web chat entry");
  ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({
    name: "main", key: WEB_CHAT_PANEL_ID, locale: LOCALE,
  }, WebChatPanel)), "daily-workspace: web chat page");
}
