// A fake Google results page + fake clock for running the real content.js
// in plain Node (no browser, nothing contacts Google). Shared by the page
// reader tests.
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { ROOT } = require("./load.js");

const SOURCE = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");
const tick = () => new Promise((r) => setImmediate(r));

function makeClock() {
  let now = 1_000_000;
  let timers = [];
  let seq = 0;
  const add = (fn, ms, repeat) => {
    const id = ++seq;
    timers.push({ id, at: now + Math.max(ms || 0, 0), fn, every: repeat ? Math.max(ms || 0, 1) : 0 });
    return id;
  };
  const clear = (id) => (timers = timers.filter((t) => t.id !== id));
  return {
    now: () => now,
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clear,
    // Runs every timer due in the next `ms`, in order.
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers[0];
        if (!t || t.at > end) break;
        now = t.at;
        if (t.every) t.at += t.every;
        else clear(t.id);
        t.fn();
        await tick();
      }
      now = end;
      await tick();
    },
  };
}

// One page load of content.js. `session` is shared between loads, like the
// browser's sessionStorage for a tab, so a reload remembers it already
// reloaded once.
function loadPage(clock, page, session, options = {}) {
  const sent = [];
  const reloads = { count: 0 };
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    window: options.window || {},
    module: { exports: {} },
    Date: { now: clock.now },
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearTimeout: clock.clear,
    clearInterval: clock.clear,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_FRAGMENT_NODE: 11 },
    document: {
      get body() {
        return { innerText: page.text };
      },
      // Set page.hidden = true for a background tab / covered window.
      get visibilityState() {
        return page.hidden ? "hidden" : "visible";
      },
      addEventListener: (type, fn) => {
        if (type === "visibilitychange") (page.listeners = page.listeners || new Set()).add(fn);
      },
      removeEventListener: (type, fn) => {
        if (page.listeners) page.listeners.delete(fn);
      },
      documentElement: {},
      // The results page's AI Mode tab, if the test page has one.
      querySelector: (sel) => (page.aiModeTab && sel.includes("udm=50") ? { click: () => page.aiModeTab.onClick() } : null),
      querySelectorAll: () => [],
    },
    location: { pathname: "/search", reload: () => reloads.count++ },
    sessionStorage: {
      getItem: (k) => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, String(v)),
    },
    chrome: { runtime: { sendMessage: options.sendMessage || ((m) => sent.push(m)) } },
  });
  vm.runInContext(SOURCE, ctx);
  return { api: ctx.module.exports, sent, reloads };
}


// The tab becoming visible or hidden, as Chrome would announce it.
function setHidden(page, hidden) {
  page.hidden = hidden;
  for (const fn of page.listeners || []) fn();
}

module.exports = { makeClock, loadPage, tick, setHidden };
