// The run engine (background.js) driven through the situations that go wrong
// in real life: CAPTCHA pages, a tab closed mid-search, Chrome restarting,
// Google returning nothing. A fake Chrome stands in for the browser; the
// answers are parsed by content.js's real parser. Nothing here contacts
// Google.
// Each test gets a time limit: a broken engine tends to hang (a reply that
// never comes) rather than fail, and a hang must show up as a failure.
const nodeTest = require("node:test");
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn);
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { loadContentParser, ROOT } = require("./load.js");
const ARF_STORE = require("../store.js");

const { parseAnswer } = loadContentParser();
const SEARCH = "https://www.google.com/search?q=";
const SORRY = "https://www.google.com/sorry/index?continue=https://www.google.com/search";
const tick = () => new Promise((r) => setImmediate(r));
async function settle() {
  for (let i = 0; i < 40; i++) await tick();
}

function makeHarness() {
  const store = {};
  const writes = []; // the keys of each storage write, in order
  const on = { message: null, alarm: null, updated: [], removed: [], startup: [], installed: [] };
  const alarms = new Map();
  const tabs = new Map();
  const activated = [];
  const navigations = [];
  // Stands in for Google redirecting a request before the page commits
  // (e.g. a blocked search going straight to its CAPTCHA page).
  let redirect = null;
  let nextTab = 1;
  let nextWindow = 1000;
  const windowsCreated = [];
  const fire = (list, ...args) => list.forEach((f) => f(...args));

  const chrome = {
    runtime: {
      id: "ext",
      onMessage: { addListener: (f) => (on.message = f) },
      onStartup: { addListener: (f) => on.startup.push(f) },
      onInstalled: { addListener: (f) => on.installed.push(f) },
    },
    storage: {
      local: {
        get: async (k) => (k in store ? { [k]: structuredClone(store[k]) } : {}),
        set: async (o) => {
          writes.push(Object.keys(o));
          Object.entries(o).forEach(([k, v]) => (store[k] = structuredClone(v)));
        },
        remove: async (k) => [].concat(k).forEach((key) => delete store[key]),
      },
    },
    alarms: {
      create: (name, o) => alarms.set(name, o),
      clear: (name) => alarms.delete(name),
      onAlarm: { addListener: (f) => (on.alarm = f) },
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabs: {
      create: async () => {
        const t = { id: nextTab++, windowId: 1, url: "about:blank" };
        tabs.set(t.id, t);
        return { ...t };
      },
      get: async (id) => {
        if (!tabs.has(id)) throw new Error("no tab");
        return { ...tabs.get(id), status: "complete" };
      },
      update: async (id, p) => {
        if (!tabs.has(id)) throw new Error("no tab");
        if (p.active) activated.push(id);
        if (p.url) navigate(id, (redirect && redirect(p.url)) || p.url);
        return { ...tabs.get(id) };
      },
      remove: async (id) => {
        if (tabs.delete(id)) setImmediate(() => fire(on.removed, id));
      },
      sendMessage: async () => ({ waiting: false }),
      onUpdated: { addListener: (f) => on.updated.push(f) },
      onRemoved: { addListener: (f) => on.removed.push(f) },
    },
    windows: {
      // A worker window: one tab in a new window, like Chrome's windows.create.
      create: async (opts) => {
        windowsCreated.push(opts);
        const t = { id: nextTab++, windowId: nextWindow++, url: opts.url || "about:blank" };
        tabs.set(t.id, t);
        return { id: t.windowId, tabs: [{ ...t }] };
      },
      update: async () => {},
      remove: async (windowId) => {
        for (const [id, t] of [...tabs]) {
          if (t.windowId === windowId && tabs.delete(id)) setImmediate(() => fire(on.removed, id));
        }
      },
      getLastFocused: async () => ({ left: 0, top: 0, width: 1920, height: 1040 }),
    },
    scripting: { executeScript: async () => {} },
  };

  // What Chrome does when a tab navigates: the URL change, then "complete".
  function navigate(id, url) {
    navigations.push(url);
    const t = tabs.get(id);
    t.url = url;
    setImmediate(() => {
      fire(on.updated, id, { url }, { ...t });
      setImmediate(() => fire(on.updated, id, { status: "complete" }, { ...t }));
    });
  }

  const unrefTimeout = (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t.unref) t.unref();
    return t;
  };
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    setTimeout: unrefTimeout, clearTimeout, URL, URLSearchParams, structuredClone, chrome,
  });
  ctx.globalThis = ctx;
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx));
  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), ctx);

  const send = (message, sender = {}) =>
    new Promise((resolve) => on.message(message, { id: "ext", ...sender }, resolve));
  const engine = () => store.arfEngine;
  const project = () => store[Object.keys(store).find((k) => k.startsWith("arfProject_"))];
  // Every company, read back from the stored pieces.
  const items = () => {
    const meta = project();
    return Array.from({ length: meta.chunkCount }, (_, n) => store[ARF_STORE.chunkKey(meta.id, n)] || []).flat();
  };
  const byName = (name) => items().find((c) => c.company_name === name);
  const workerTab = () => {
    const w = (engine().workers || [])[0];
    return w && w.tabId != null ? tabs.get(w.tabId) : null;
  };

  return {
    ctx, store, writes, windowsCreated, send, engine, project, items, byName, workerTab, tabs, alarms, activated, navigate, navigations,
    setRedirect(fn) {
      redirect = fn;
    },
    // The page in a tab finishing loading (or being refreshed) without its
    // URL changing.
    async pageLoaded(id) {
      for (const f of on.updated) f(id, { status: "complete" }, { ...tabs.get(id) });
      await settle();
    },
    // The way the popup does it: write the pieces, then register them.
    async create(names, opts = {}) {
      const projectId = ARF_STORE.newProjectId();
      const chunks = ARF_STORE.buildChunks(names.map((n) => ({ company_name: n })));
      for (const { n, items } of chunks) store[ARF_STORE.chunkKey(projectId, n)] = structuredClone(items);
      const res = await send({
        type: "CREATE_PROJECT", projectId, name: "Test", total: names.length, chunkCount: chunks.length,
        batchSize: opts.batchSize || 3, concurrency: opts.concurrency || 1, delayMinSec: 2, delayMaxSec: 3, fields: opts.fields,
      });
      assert.ok(res && res.ok, `project created: ${JSON.stringify(res)}`);
      return res.projectId;
    },
    async start(projectId) {
      await send({ type: "START", projectId });
      await settle();
    },
    // Plays the content script on the worker tab: read the batch, "answer"
    // it with answerFor(items), parse that with the real parser, report.
    async answer(answerFor, extra = {}) {
      const tab = workerTab();
      assert.ok(tab && tab.url.startsWith(SEARCH), "worker tab should be on a search page");
      const sender = { tab: { id: tab.id, url: tab.url } };
      const current = await send({ type: "GET_CURRENT" }, sender);
      assert.ok(current, "the worker tab should have a batch to answer");
      const n = current.items.length;
      const parsed = parseAnswer(answerFor(current.items), n);
      const results = current.items.map((it, i) => {
        const b = parsed.blocks.get(i + 1);
        if (!b || !b.answered) return { itemId: it.itemId, status: "missing" };
        return { itemId: it.itemId, status: b.entities.length ? "found" : "not_found", description: b.description, entities: b.entities };
      });
      await send({ type: "RESULT", batchToken: current.batchToken, results, ...extra }, sender);
      await settle();
      return current.items.map((it) => it.company_name);
    },
    // The delay between batches elapsing.
    async nextBatch() {
      for (const name of [...alarms.keys()].filter((n) => n.startsWith("arf-next-"))) {
        alarms.delete(name);
        on.alarm({ name });
      }
      await settle();
    },
    // A named alarm going off, through the engine's real alarm listener.
    async fireAlarm(name) {
      alarms.delete(name);
      on.alarm({ name });
      await settle();
    },
    async fireWatchdog() {
      alarms.delete("arf-watchdog-0");
      on.alarm({ name: "arf-watchdog-0" });
      await settle();
    },
    async closeTab(id) {
      await chrome.tabs.remove(id);
      await settle();
    },
    async restartChrome() {
      on.startup.forEach((f) => f());
      await settle();
    },
  };
}

// A fake AI answer: every company gets one on-list classification, except
// those in `skip` (no block at all) and `none` (explicit NONE).
function answers({ skip = [], none = [] } = {}) {
  return (items) =>
    items
      .map((it, i) => {
        if (skip.includes(it.company_name)) return "";
        if (none.includes(it.company_name)) return `COMPANY ${i + 1}\nDESCRIPTION: NONE\nENTITY: NONE`;
        return `COMPANY ${i + 1}\nDESCRIPTION: ${it.company_name} sells seeds.\nENTITY: Seeds & biologicals | ROLES: Seed Distributor [Distributor]`;
      })
      .filter(Boolean)
      .join("\n") + "\nEND OF ANSWERS";
}
const nothing = () => "AI Overview is not available for this search.";

test("a company the AI skipped is tried once more in a later batch, then recorded not found", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D", "E"]));
  assert.deepStrictEqual(await h.answer(answers({ skip: ["B"] })), ["A", "B", "C"]);
  assert.strictEqual(h.byName("B").status, "pending");
  assert.strictEqual(h.byName("B").attempts, 1);
  await h.nextBatch();
  assert.deepStrictEqual(await h.answer(answers({ skip: ["B"] })), ["B", "D", "E"]);
  assert.strictEqual(h.byName("B").status, "not_found");
  for (const n of ["A", "C", "D", "E"]) assert.strictEqual(h.byName(n).status, "found", n);
  await h.nextBatch();
  assert.strictEqual(h.engine().isRunning, false, "the run ends by itself when nothing is left");
});

test("a skipped company that is answered on its second try is found", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  await h.answer(answers({ skip: ["B"] }));
  await h.nextBatch();
  await h.answer(answers());
  assert.strictEqual(h.byName("B").status, "found");
});

test("an explicit NONE answer is final straight away - no retry", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "Ghost", "C"]));
  await h.answer(answers({ none: ["Ghost"] }));
  assert.strictEqual(h.byName("Ghost").status, "not_found");
  assert.strictEqual(h.byName("Ghost").attempts, 0);
});

test("Google's CAPTCHA page pauses the run and brings the tab forward; solving it resumes the run", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  const tab = h.workerTab();
  const searchUrl = tab.url;

  h.navigate(tab.id, SORRY); // Google redirects the search to its CAPTCHA page
  await settle();
  assert.strictEqual(h.engine().isPaused, true);
  assert.strictEqual(h.engine().pauseKind, "captcha");
  assert.match(h.engine().pauseReason, /CAPTCHA showing for: A, B, C/);
  assert.ok(h.activated.includes(tab.id), "the CAPTCHA tab is brought to the front");
  assert.ok(h.alarms.get("arf-watchdog-0").delayInMinutes >= 10, "a person gets 10 minutes");

  h.navigate(tab.id, searchUrl); // solved: Google sends the tab back to the search
  await settle();
  assert.strictEqual(h.engine().isPaused, false, "the run resumes by itself");
  assert.ok(h.alarms.get("arf-watchdog-0").delayInMinutes < 10, "the normal timer is back for the search itself");

  await h.answer(answers());
  for (const n of ["A", "B", "C"]) assert.strictEqual(h.byName(n).status, "found", n);
  await h.nextBatch();
  assert.deepStrictEqual(await h.answer(answers()), ["D"], "and the run carries on");
});

test("a CAPTCHA page too long to show (Google's 400 error) is swapped for a short search's CAPTCHA, then the real search runs", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  const tab = h.workerTab();
  const searchUrl = tab.url;
  const landing = "https://www.google.com/search?q=agriculture%20companies&hl=en&pws=0";
  const sorryFor = (u) => `https://www.google.com/sorry/index?continue=${encodeURIComponent(u)}&q=token`;

  // While blocked, Google sends every search to its CAPTCHA page.
  h.setRedirect((u) => (u.startsWith(SEARCH) ? sorryFor(u) : null));
  const longSorry = sorryFor(searchUrl);
  assert.ok(longSorry.length > 4000, `the real CAPTCHA page address is ${longSorry.length} characters`);
  h.navigate(tab.id, longSorry); // what the screenshot showed
  await settle();

  assert.strictEqual(h.engine().isPaused, true);
  assert.ok(h.activated.includes(tab.id), "the tab is brought to the front");
  assert.strictEqual(h.tabs.get(tab.id).url, sorryFor(landing), "now on the SHORT search's CAPTCHA page, which works");
  await h.pageLoaded(tab.id);
  assert.strictEqual(h.tabs.get(tab.id).url, sorryFor(landing), "and left there for you to solve");

  // Solved: Google is happy again and sends the tab back to the short search.
  h.setRedirect(null);
  const contentOnLanding = await h.send({ type: "GET_CURRENT" }, { tab: { id: tab.id, url: landing } });
  assert.strictEqual(contentOnLanding, null, "the stand-in search is never read as an answer");
  h.navigate(tab.id, landing);
  await settle();
  assert.strictEqual(h.engine().isPaused, false, "the run resumes");
  assert.strictEqual(h.tabs.get(tab.id).url, searchUrl, "and the tab goes on to the batch's real search");

  await h.answer(answers());
  for (const n of ["A", "B", "C"]) assert.strictEqual(h.byName(n).status, "found", n);
});

test("if Google keeps refusing even the short search, the tab is not bounced around forever", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A"]));
  const tab = h.workerTab();
  const sorryFor = (u) => `https://www.google.com/sorry/index?continue=${encodeURIComponent(u)}&q=token`;
  // Every search, short or long, comes back as a too-long CAPTCHA page.
  const longTail = "x".repeat(5000);
  h.setRedirect((u) => (u.startsWith(SEARCH) ? sorryFor(u + longTail) : null));
  h.navigate(tab.id, sorryFor(tab.url + longTail));
  await settle();
  assert.ok(h.navigations.length < 12, `navigated ${h.navigations.length} times`);
  assert.strictEqual(h.engine().isPaused, true, "still waiting for a person");
});

test("solved, but Google lands on its home page: the tab is sent back to the same search", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B"]));
  const tab = h.workerTab();
  const searchUrl = tab.url;
  h.navigate(tab.id, SORRY);
  await settle();
  h.navigate(tab.id, "https://www.google.com/");
  await settle();
  assert.strictEqual(h.tabs.get(tab.id).url, searchUrl);
  assert.strictEqual(h.engine().isPaused, false);
  await h.answer(answers());
  assert.strictEqual(h.byName("A").status, "found");
});

test("the cookie-consent page pauses the run the same way, with its own message", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A"]));
  const tab = h.workerTab();
  const searchUrl = tab.url;
  h.navigate(tab.id, "https://consent.google.com/ml?continue=x");
  await settle();
  assert.strictEqual(h.engine().isPaused, true);
  assert.match(h.engine().pauseReason, /accept or reject cookies/);
  h.navigate(tab.id, searchUrl);
  await settle();
  assert.strictEqual(h.engine().isPaused, false);
});

test("a CAPTCHA shown on the results page itself, solved without leaving the page, resumes on the answer", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B"]));
  const tab = h.workerTab();
  const sender = { tab: { id: tab.id, url: tab.url } };
  const current = await h.send({ type: "GET_CURRENT" }, sender);
  await h.send({ type: "CAPTCHA_DETECTED", batchToken: current.batchToken }, sender);
  await settle();
  assert.strictEqual(h.engine().isPaused, true);
  await h.answer(answers());
  assert.strictEqual(h.engine().isPaused, false);
  assert.strictEqual(h.byName("A").status, "found");
});

test("an inline CAPTCHA page finishing loading, or being refreshed, never triggers a reload loop", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B"]));
  const tab = h.workerTab();
  const sender = { tab: { id: tab.id, url: tab.url } };
  const current = await h.send({ type: "GET_CURRENT" }, sender);
  await h.send({ type: "CAPTCHA_DETECTED", batchToken: current.batchToken }, sender);
  await settle();
  const before = h.navigations.length;
  await h.pageLoaded(tab.id);
  await h.pageLoaded(tab.id);
  assert.strictEqual(h.navigations.length, before, "the extension did not navigate the tab");
  assert.strictEqual(h.engine().isPaused, true, "still waiting for the CAPTCHA");
});

test("repeated page loads off the search after a CAPTCHA never cause more than a couple of resends", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A"]));
  const tab = h.workerTab();
  const searchUrl = tab.url;
  h.navigate(tab.id, SORRY);
  await settle();
  for (let i = 0; i < 5; i++) {
    h.tabs.get(tab.id).url = "https://www.google.com/";
    await h.pageLoaded(tab.id);
  }
  const resends = h.navigations.filter((u) => u === searchUrl).length - 1;
  assert.ok(resends >= 1 && resends <= 2, `sent back ${resends} time(s)`);
  assert.strictEqual(h.engine().isPaused, false, "arriving back on the search resumed the run");
});

test("CAPTCHA not solved in 10 minutes: companies blocked, run stays paused; Resume searches them again", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"]));
  const tab = h.workerTab();
  h.navigate(tab.id, SORRY);
  await settle();
  await h.fireWatchdog(); // the 10 minutes run out
  assert.strictEqual(h.byName("A").status, "blocked");
  assert.strictEqual(h.engine().isPaused, true);
  assert.strictEqual(h.engine().pauseKind, "captcha_giveup");

  // Even if it gets solved late, a give-up pause waits for Resume.
  await h.send({ type: "RESUME" });
  await settle();
  assert.strictEqual(h.byName("A").status, "pending", "Resume puts blocked companies back in the queue");
  assert.strictEqual(h.engine().isPaused, false);
  h.navigate(h.workerTab().id, SEARCH + "x"); // the tab is free again: the next batch navigates it
  await settle();
});

test("closing the worker tab mid-search loses nothing: its companies stay queued and get a new tab", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"]));
  const first = h.workerTab();
  await h.closeTab(first.id);
  assert.strictEqual(h.byName("A").status, "pending");
  assert.strictEqual(h.byName("A").attempts, 0, "not counted as a failed try");
  assert.deepStrictEqual(h.engine().workers[0].currentItemIds, []);
  assert.strictEqual(h.alarms.has("arf-watchdog-0"), false);
  await h.nextBatch();
  assert.notStrictEqual(h.workerTab().id, first.id, "a fresh tab");
  assert.deepStrictEqual(await h.answer(answers()), ["A", "B", "C"]);
});

test("closing the tab that shows the CAPTCHA keeps the run paused until Resume", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B"]));
  const tab = h.workerTab();
  h.navigate(tab.id, SORRY);
  await settle();
  await h.closeTab(tab.id);
  assert.strictEqual(h.engine().isPaused, true);
  assert.strictEqual(h.engine().pauseKind, "manual");
  assert.match(h.engine().pauseReason, /closed before it was solved/);
  assert.strictEqual(h.byName("A").status, "pending");
});

test("a tab that never reports back (page failed to load) counts one try, and the run moves on", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  await h.fireWatchdog();
  assert.strictEqual(h.byName("A").status, "pending");
  assert.strictEqual(h.byName("A").attempts, 1);
  assert.deepStrictEqual(h.engine().workers[0].currentItemIds, [], "the worker is freed");
  await h.nextBatch();
  assert.deepStrictEqual(await h.answer(answers()), ["A", "B", "C"]);
});

test("several searches in a row with no answer at all pause the run instead of writing everything off", async () => {
  const h = makeHarness();
  const names = Array.from({ length: 15 }, (_, i) => `C${i}`);
  await h.start(await h.create(names));
  for (let i = 0; i < 4; i++) {
    await h.answer(nothing);
    await h.nextBatch();
  }
  assert.strictEqual(h.engine().isPaused, true);
  assert.strictEqual(h.engine().pauseKind, "empty_streak");
  assert.match(h.engine().pauseReason, /No answers came back for 4 searches in a row/);
  const counts = { pending: 0, not_found: 0 };
  for (const c of h.items()) counts[c.status]++;
  assert.ok(counts.pending >= 6, "most companies are still waiting, not written off");

  await h.send({ type: "RESUME" });
  await settle();
  assert.strictEqual(h.engine().isPaused, false);
  assert.strictEqual(h.engine().emptyStreak, 0);
});

test("one answered company resets the no-answer streak", async () => {
  const h = makeHarness();
  await h.start(await h.create(Array.from({ length: 12 }, (_, i) => `C${i}`)));
  for (let i = 0; i < 3; i++) {
    await h.answer(nothing);
    await h.nextBatch();
  }
  await h.answer(answers());
  assert.strictEqual(h.engine().emptyStreak, 0);
  assert.strictEqual(h.engine().isPaused, false);
});

test("Chrome restarting mid-run pauses it; Resume continues with nothing lost", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  await h.restartChrome();
  assert.strictEqual(h.engine().isPaused, true);
  assert.match(h.engine().pauseReason, /Chrome was restarted/);
  assert.deepStrictEqual(h.engine().workers[0].currentItemIds, []);
  assert.strictEqual(h.byName("A").status, "pending");
  await h.send({ type: "RESUME" });
  await settle();
  assert.deepStrictEqual(await h.answer(answers()), ["A", "B", "C"]);
});

test("Stop mid-search keeps the companies queued and does not start another search", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"]));
  const tab = h.workerTab();
  await h.send({ type: "STOP" });
  await settle();
  assert.strictEqual(h.tabs.has(tab.id), false, "the worker tab is closed");
  assert.strictEqual(h.engine().isRunning, false);
  assert.strictEqual(h.byName("A").status, "pending");
  assert.strictEqual([...h.alarms.keys()].some((n) => n.startsWith("arf-next-")), false);
});

test("a late answer from a batch the worker already gave up on is ignored", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  const tab = h.workerTab();
  const sender = { tab: { id: tab.id, url: tab.url } };
  const stale = await h.send({ type: "GET_CURRENT" }, sender);
  await h.fireWatchdog();
  await h.send({
    type: "RESULT", batchToken: stale.batchToken,
    results: stale.items.map((it) => ({ itemId: it.itemId, status: "found", entities: [{ entity: "Poultry", roles: ["Hatchery"] }] })),
  }, sender);
  await settle();
  assert.strictEqual(h.byName("A").status, "pending", "the stale report did not overwrite anything");
});

// --- Big projects: stored in pieces ---

test("a 50,000-company project is created from pieces with a tiny message, and a batch rewrites only its own piece", async () => {
  const h = makeHarness();
  const names = Array.from({ length: 50735 }, (_, i) => `Company ${i}`);
  const pid = await h.create(names);
  const meta = h.project();
  assert.strictEqual(meta.total, 50735);
  assert.strictEqual(meta.chunkCount, 102);
  assert.strictEqual(meta.counts.pending, 50735);
  assert.ok(JSON.stringify(meta).length < 50000, "the project summary the popup polls stays small");

  await h.start(pid);
  h.writes.length = 0;
  assert.deepStrictEqual(await h.answer(answers()), ["Company 0", "Company 1", "Company 2"]);
  const chunkWrites = h.writes.flat().filter((k) => k.startsWith("arfChunk_"));
  assert.deepStrictEqual(chunkWrites, [ARF_STORE.chunkKey(pid, 0)], "one piece rewritten, not the whole project");
  assert.strictEqual(h.project().counts.found, 3);
  assert.strictEqual(h.project().counts.pending, 50732);
});

test("claiming skips pieces with nothing pending and carries on in the next one", async () => {
  const h = makeHarness();
  const pid = await h.create(Array.from({ length: 1001 }, (_, i) => `C${i}`));
  // Pretend the first two pieces (1,000 companies) are already done.
  for (const n of [0, 1]) {
    const key = ARF_STORE.chunkKey(pid, n);
    h.store[key] = h.store[key].map((it) => ({ ...it, status: "found" }));
  }
  const meta = h.project();
  meta.chunkCounts[0] = { pending: 0, found: 500, blocked: 0, not_found: 0 };
  meta.chunkCounts[1] = { pending: 0, found: 500, blocked: 0, not_found: 0 };
  await h.start(pid);
  assert.deepStrictEqual(await h.answer(answers()), ["C1000"]);
});

test("a half-finished import (a missing piece) is refused instead of becoming a project with companies missing", async () => {
  const h = makeHarness();
  const projectId = ARF_STORE.newProjectId();
  const chunks = ARF_STORE.buildChunks(Array.from({ length: 1200 }, (_, i) => ({ company_name: `C${i}` })));
  for (const { n, items } of chunks) if (n !== 1) h.store[ARF_STORE.chunkKey(projectId, n)] = items;
  const res = await h.send({ type: "CREATE_PROJECT", projectId, name: "X", total: 1200, chunkCount: 3 });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /incomplete \(part 2 of 3 is missing\)/);
  assert.strictEqual(h.project(), undefined);

  const bad = await h.send({ type: "CREATE_PROJECT", projectId: "../evil", name: "X", total: 1, chunkCount: 1 });
  assert.strictEqual(bad.ok, false);
});

test("two answers saved at the same moment into the same piece both survive", async () => {
  const h = makeHarness();
  const pid = await h.create(["A", "B", "C", "D"]);
  const setStatus = (id, status) => h.ctx.updateItems(pid, [id], (byId) => {
    byId.get(id).status = status;
  });
  await Promise.all([setStatus("r0", "found"), setStatus("r1", "not_found")]);
  assert.strictEqual(h.byName("A").status, "found");
  assert.strictEqual(h.byName("B").status, "not_found");
  assert.deepStrictEqual(h.project().counts, { pending: 2, found: 1, blocked: 0, not_found: 1 });
});

test("Delete removes every piece of the project", async () => {
  const h = makeHarness();
  const pid = await h.create(Array.from({ length: 1200 }, (_, i) => `C${i}`));
  await h.send({ type: "DELETE_PROJECT", projectId: pid });
  await settle();
  assert.deepStrictEqual(Object.keys(h.store).filter((k) => k.includes(pid)), []);
});

test("Retry not-found rows only touches the pieces that hold not-found companies", async () => {
  const h = makeHarness();
  const pid = await h.create(Array.from({ length: 1200 }, (_, i) => `C${i}`));
  const key = ARF_STORE.chunkKey(pid, 2);
  h.store[key] = h.store[key].map((it, i) => (i < 5 ? { ...it, status: "not_found", attempts: 2 } : it));
  h.project().chunkCounts[2] = ARF_STORE.countsOfItems(h.store[key]);
  h.writes.length = 0;
  const res = await h.send({ type: "RETRY_NOT_FOUND", projectId: pid });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(res)), { ok: true, count: 5 });
  assert.deepStrictEqual(h.writes.flat().filter((k) => k.startsWith("arfChunk_")), [key]);
  assert.strictEqual(h.byName("C1000").status, "pending");
  assert.strictEqual(h.byName("C1000").attempts, 0);
});

test("searches where Google shows no AI Overview never pause the run - it just moves on", async () => {
  const h = makeHarness();
  await h.start(await h.create(Array.from({ length: 30 }, (_, i) => `C${i}`)));
  let batches = 0;
  while (h.workerTab() && h.engine().isRunning && batches < 40) {
    await h.answer(nothing, { noAiAnswer: true });
    await h.nextBatch();
    batches++;
    assert.strictEqual(h.engine().isPaused, false, `still running after ${batches} empty searches`);
  }
  assert.strictEqual(h.engine().isRunning, false, "the run reached the end of the list");
  assert.ok(h.items().every((c) => c.status === "not_found" && c.attempts === 2), "each company got its 2 tries");
  assert.strictEqual(batches, 20, "30 companies x 2 tries / 3 per search");
});

test("if Chrome moves the AI Mode page to its unreadable chrome:// page, the tab goes straight back to the search", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B"]));
  const tab = h.workerTab();
  const searchUrl = tab.url;
  h.navigate(tab.id, "chrome://contextual-tasks/?q=I%20will%20list");
  await settle();
  assert.strictEqual(h.tabs.get(tab.id).url, searchUrl);
  await h.answer(answers());
  assert.strictEqual(h.byName("A").status, "found");
});

// --- Google's AI answer limit ---

// The tests just below use where: "results" - the limit on the normal results
// page, which pauses the run. The limit in AI Mode (which does not) is tested
// further down.
async function hitLimit(h, where = "results") {
  const tab = h.workerTab();
  const sender = { tab: { id: tab.id, url: tab.url } };
  const current = await h.send({ type: "GET_CURRENT" }, sender);
  await h.send({ type: "AI_LIMITED", batchToken: current.batchToken, where }, sender);
  await settle();
  return current;
}
async function fireCooldown(h) {
  assert.ok(h.alarms.has("arf-ai-cooldown"), "a cool-down timer is set");
  await h.fireAlarm("arf-ai-cooldown");
}

test("Google's AI limit pauses the run, gives the batch back untouched, and resumes by itself after the cool-down", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  await hitLimit(h);

  assert.strictEqual(h.engine().isPaused, true);
  assert.strictEqual(h.engine().pauseKind, "ai_limit");
  assert.match(h.engine().pauseReason, /limit for AI answers.*resumes by itself at .* \(in 5 min\)/);
  assert.strictEqual(h.alarms.get("arf-ai-cooldown").delayInMinutes, 5);
  for (const n of ["A", "B", "C"]) {
    assert.strictEqual(h.byName(n).status, "pending", n);
    assert.strictEqual(h.byName(n).attempts, 0, `${n}: no try counted`);
  }
  assert.deepStrictEqual(h.engine().workers[0].currentItemIds, []);

  await fireCooldown(h);
  assert.strictEqual(h.engine().isPaused, false, "resumed by itself");
  assert.deepStrictEqual(await h.answer(answers()), ["A", "B", "C"], "the same companies are searched again");
  assert.strictEqual(h.engine().aiLimitHits, 0, "a real answer resets the cool-down ladder");
});

test("hitting the limit again straight after waits longer each time: 5, 10, 20, 40, then 60 min", async () => {
  const h = makeHarness();
  await h.start(await h.create(Array.from({ length: 6 }, (_, i) => `C${i}`)));
  const waits = [];
  for (let i = 0; i < 6; i++) {
    await hitLimit(h);
    waits.push(h.alarms.get("arf-ai-cooldown").delayInMinutes);
    await fireCooldown(h);
  }
  assert.deepStrictEqual(waits, [5, 10, 20, 40, 60, 60]);
});

test("a second tab hitting the same limit during the pause doesn't restart or lengthen the cool-down", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"]));
  const tabId = h.workerTab().id;
  await hitLimit(h);
  const firstResumeAt = h.engine().resumeAt;
  h.alarms.delete("arf-ai-cooldown");
  // Another tab still had a batch in flight when the pause began; it now
  // runs into the same limit.
  await h.ctx.mutateEngine((e) => {
    const workers = e.workers.slice();
    workers[0] = { ...workers[0], tabId, currentItemIds: ["r0", "r1"], currentNames: ["A", "B"], batchToken: "b_other" };
    return { workers };
  });
  await h.send({ type: "AI_LIMITED", batchToken: "b_other" }, { tab: { id: tabId, url: h.tabs.get(tabId).url } });
  await settle();
  assert.deepStrictEqual(h.engine().workers[0].currentItemIds, [], "its batch is given back too");
  assert.strictEqual(h.engine().resumeAt, firstResumeAt, "cool-down not restarted");
  assert.strictEqual(h.engine().aiLimitHits, 1, "not counted as a second hit");
  assert.strictEqual(h.alarms.has("arf-ai-cooldown"), false, "no new timer");
});

test("clicking Resume during the cool-down resumes now and cancels the timer", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"]));
  await hitLimit(h);
  await h.send({ type: "RESUME" });
  await settle();
  assert.strictEqual(h.engine().isPaused, false);
  assert.strictEqual(h.alarms.has("arf-ai-cooldown"), false);
});

test("if a CAPTCHA is still unsolved when the cool-down ends, the run stays paused for the CAPTCHA", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"]));
  h.navigate(h.workerTab().id, SORRY); // CAPTCHA first
  await settle();
  await h.ctx.mutateEngine(() => ({ pauseKind: "ai_limit" })); // then the AI limit took over the pause
  await h.fireAlarm("arf-ai-cooldown");
  assert.strictEqual(h.engine().isPaused, true);
  assert.strictEqual(h.engine().pauseKind, "captcha");
  assert.match(h.engine().pauseReason, /CAPTCHA showing/);
});

// --- No maximum on companies per search ---

test("companies per search has no maximum", () => {
  const h = makeHarness();
  assert.strictEqual(h.ctx.clampBatchSize(50), 50);
  assert.strictEqual(h.ctx.clampBatchSize(0), 3, "0 / empty falls back to the default");
  assert.strictEqual(h.ctx.clampBatchSize(-4), 1);
});

test("a batch too big for one Google link is fitted to what the link can carry; the rest wait for the next search", async () => {
  const h = makeHarness();
  const names = Array.from({ length: 300 }, (_, i) => `Example Agro Industries Private Limited ${i}`);
  await h.start(await h.create(names, { batchSize: 300 }));
  const first = h.engine().workers[0];
  assert.ok(first.searchUrl.length <= 29000, `link is ${first.searchUrl.length} characters`);
  assert.ok(first.currentItemIds.length > 50 && first.currentItemIds.length < 300, `claimed ${first.currentItemIds.length}`);
  const claimed = first.currentItemIds.length;
  await h.answer(answers());
  await h.nextBatch();
  assert.strictEqual(h.engine().workers[0].currentItemIds[0], `r${claimed}`, "the next search carries on where that one stopped");
});

test("a 15-company batch is answered and read in full", async () => {
  const h = makeHarness();
  const names = Array.from({ length: 15 }, (_, i) => `C${i}`);
  await h.start(await h.create(names, { batchSize: 15 }));
  assert.strictEqual((await h.answer(answers())).length, 15);
  assert.ok(h.items().every((c) => c.status === "found"));
});

// --- A CAPTCHA solved after the 10-minute give-up ---

test("a CAPTCHA solved after the 10-minute give-up resumes the run by itself (the 'stuck on agriculture companies' report)", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"]));
  const tab = h.workerTab();
  const longSorry = `https://www.google.com/sorry/index?continue=${encodeURIComponent(tab.url)}&q=token`;
  const landing = "https://www.google.com/search?q=agriculture%20companies&hl=en&pws=0";
  h.setRedirect((u) => (u === landing ? `https://www.google.com/sorry/index?continue=${encodeURIComponent(landing)}` : null));
  h.navigate(tab.id, longSorry);
  await settle();
  assert.match(h.tabs.get(tab.id).url, /\/sorry\/index\?continue=.*agriculture/, "on the short search's CAPTCHA");

  await h.fireWatchdog(); // nobody solved it within 10 minutes
  assert.strictEqual(h.engine().pauseKind, "captcha_giveup");
  assert.strictEqual(h.byName("A").status, "blocked");

  // ...then it is solved: Google returns to the stand-in search with its exemption token.
  h.setRedirect(null);
  h.navigate(tab.id, `${landing}&google_abuse=GOOGLE_ABUSE_EXEMPTION%3DID%3D438aa6dd63719147`);
  await settle();

  assert.strictEqual(h.engine().isPaused, false, "the run resumes - solving it late still counts");
  assert.strictEqual(h.byName("A").status, "pending", "the blocked companies go back in the queue");
  assert.ok(h.tabs.get(tab.id).url.startsWith(SEARCH) && !h.tabs.get(tab.id).url.includes("agriculture%20companies"),
    "and the tab moves on to a real search");
});

test("during a CAPTCHA give-up pause, an ordinary page load does not resume the run by accident", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"]));
  const tab = h.workerTab();
  h.navigate(tab.id, SORRY);
  await settle();
  await h.fireWatchdog();
  assert.strictEqual(h.engine().pauseKind, "captcha_giveup");
  h.navigate(tab.id, `${SEARCH}something+else`); // no exemption token, not the stand-in search
  await settle();
  assert.strictEqual(h.engine().isPaused, true, "still waiting for Resume");
  assert.strictEqual(h.byName("A").status, "blocked");
});

// --- What to find ---

test("a Description-only project sends the short question and counts a description as found", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C"], { fields: ["description"] }));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.project().fields)), ["description"]);
  const q = new URL(h.workerTab().url).searchParams.get("q");
  assert.doesNotMatch(q, /LIST|ENTITY/);
  assert.ok(q.length < 2000, `question is ${q.length} characters`);
  await h.answer((items) =>
    items.map((it, i) => `COMPANY ${i + 1}\nDESCRIPTION: ${it.company_name} makes things.`).join("\n") + "\nEND OF ANSWERS"
  );
  for (const n of ["A", "B", "C"]) {
    assert.strictEqual(h.byName(n).status, "found", n);
    assert.strictEqual(h.byName(n).description, `${n} makes things.`);
  }
});

test("a project without a choice (or made before the choice existed) asks for everything", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A"]));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.project().fields)), ["description", "entities", "roles", "businessType"]);
  assert.match(new URL(h.workerTab().url).searchParams.get("q"), /LIST - each line is an entity/);
});

// --- Google's AI limit hit in AI Mode: the run carries on, only AI Mode rests ---

async function getCurrent(h) {
  const tab = h.workerTab();
  return h.send({ type: "GET_CURRENT" }, { tab: { id: tab.id, url: tab.url } });
}

test("the AI limit in AI Mode does NOT pause the run - AI Mode rests, the batch waits for it, the rest carries on", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D", "E", "F"]));
  const before = Date.now();
  await hitLimit(h, "ai_mode");

  assert.strictEqual(h.engine().isPaused, false, "the run is not paused");
  assert.ok(h.engine().aiModeBlockedUntil >= before + 5 * 60000, "AI Mode rests 5 minutes");
  assert.strictEqual(h.alarms.has("arf-ai-cooldown"), false, "no pause timer");
  for (const n of ["A", "B", "C"]) {
    assert.strictEqual(h.byName(n).status, "pending", n);
    assert.strictEqual(h.byName(n).attempts, 0, `${n}: no try counted`);
    assert.strictEqual(h.byName(n).notBefore, h.engine().aiModeBlockedUntil, `${n} waits for AI Mode`);
  }

  await h.nextBatch();
  const current = await getCurrent(h);
  assert.deepStrictEqual(current.items.map((i) => i.company_name), ["D", "E", "F"], "the run carries on with other companies");
  assert.strictEqual(current.aiModeAllowed, false, "the page is told not to use AI Mode");
  await h.answer(answers());
  assert.strictEqual(h.byName("D").status, "found", "AI Overview answers still come in");
});

test("during the rest, a batch with no AI Overview waits for AI Mode instead of using up a try", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D", "E", "F"]));
  await hitLimit(h, "ai_mode");
  await h.nextBatch();
  const tab = h.workerTab();
  const sender = { tab: { id: tab.id, url: tab.url } };
  const current = await getCurrent(h);
  await h.send({
    type: "RESULT", batchToken: current.batchToken, noAiAnswer: true, answeredBy: "ai_overview",
    results: current.items.map((it) => ({ itemId: it.itemId, status: "deferred" })),
  }, sender);
  await settle();
  for (const n of ["D", "E", "F"]) {
    assert.strictEqual(h.byName(n).status, "pending", n);
    assert.strictEqual(h.byName(n).attempts, 0, `${n}: no try counted`);
    assert.strictEqual(h.byName(n).notBefore, h.engine().aiModeBlockedUntil);
  }
});

test("when only companies waiting for AI Mode are left, the run waits for them instead of ending - then searches them with AI Mode", async () => {
  const h = makeHarness();
  const pid = await h.create(["A", "B", "C"]);
  await h.start(pid);
  await hitLimit(h, "ai_mode");
  await h.nextBatch();
  assert.strictEqual(h.engine().isRunning, true, "not finished - companies are still waiting");
  assert.ok([...h.alarms.keys()].some((n) => n.startsWith("arf-next-")), "it checks back later");
  assert.deepStrictEqual(h.engine().workers[0].currentItemIds, [], "nothing searched meanwhile");

  // The rest ends.
  await h.ctx.mutateEngine(() => ({ aiModeBlockedUntil: Date.now() - 1 }));
  const key = ARF_STORE.chunkKey(pid, 0);
  h.store[key] = h.store[key].map((it) => ({ ...it, notBefore: Date.now() - 1 }));
  await h.nextBatch();
  const current = await getCurrent(h);
  assert.deepStrictEqual(current.items.map((i) => i.company_name), ["A", "B", "C"]);
  assert.strictEqual(current.aiModeAllowed, true, "AI Mode may be used again");
});

test("AI Mode's rest grows 5, 10, 20... if it is hit again right after; another tab hitting it mid-rest doesn't lengthen it", async () => {
  const h = makeHarness();
  await h.start(await h.create(Array.from({ length: 30 }, (_, i) => `C${i}`)));
  const t0 = Date.now();
  await hitLimit(h, "ai_mode");
  const firstUntil = h.engine().aiModeBlockedUntil;
  assert.ok(firstUntil - t0 >= 5 * 60000 && firstUntil - t0 < 6 * 60000);

  await h.nextBatch();
  await hitLimit(h, "ai_mode"); // still resting: same end time, not a second hit
  assert.strictEqual(h.engine().aiModeBlockedUntil, firstUntil);
  assert.strictEqual(h.engine().aiModeLimitHits, 1);

  await h.ctx.mutateEngine(() => ({ aiModeBlockedUntil: Date.now() - 1 })); // rest over
  await h.nextBatch();
  const t1 = Date.now();
  await hitLimit(h, "ai_mode"); // hit again straight away
  assert.ok(h.engine().aiModeBlockedUntil - t1 >= 10 * 60000, "second rest is 10 minutes");
  assert.strictEqual(h.engine().aiModeLimitHits, 2);
});

test("only an answer from AI Mode itself resets AI Mode's rest ladder", async () => {
  const h = makeHarness();
  await h.start(await h.create(Array.from({ length: 12 }, (_, i) => `C${i}`)));
  await h.ctx.mutateEngine(() => ({ aiModeLimitHits: 2 }));
  await h.answer(answers(), { answeredBy: "ai_overview" });
  assert.strictEqual(h.engine().aiModeLimitHits, 2, "an AI Overview answer says nothing about AI Mode");
  await h.nextBatch();
  await h.answer(answers(), { answeredBy: "ai_mode" });
  assert.strictEqual(h.engine().aiModeLimitHits, 0);
});

// --- One window per tab ---

test("each worker gets its own window, tiled side by side over the screen - and Stop closes them", async () => {
  const h = makeHarness();
  await h.start(await h.create(Array.from({ length: 20 }, (_, i) => `C${i}`), { concurrency: 4 }));
  for (let i = 1; i < 4; i++) await h.ctx.processNext(i); // the stagger, without waiting 4s each
  await settle();
  const workers = h.engine().workers;
  assert.strictEqual(new Set(workers.map((w) => w.windowId)).size, 4, "4 different windows");
  assert.ok(workers.every((w) => w.ownsWindow), "all ours");
  // A 2 x 2 grid over the 1920 x 1040 screen the run was started from.
  assert.deepStrictEqual(
    h.windowsCreated.map((o) => [o.left, o.top, o.width, o.height]).sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    [[0, 0, 960, 520], [960, 0, 960, 520], [0, 520, 960, 520], [960, 520, 960, 520]]
  );
  assert.ok(h.windowsCreated.every((o) => o.focused === true && o.type === "normal"));

  const tabIds = workers.map((w) => w.tabId);
  await h.send({ type: "STOP" });
  await settle();
  assert.ok(tabIds.every((id) => !h.tabs.has(id)), "the worker windows are closed");
});

test("with several tabs waiting on a CAPTCHA, solving one brings the next one to the front", async () => {
  const h = makeHarness();
  await h.start(await h.create(Array.from({ length: 12 }, (_, i) => `C${i}`), { concurrency: 2 }));
  await h.ctx.processNext(1);
  await settle();
  const [w0, w1] = h.engine().workers;
  const url0 = h.tabs.get(w0.tabId).url;
  h.navigate(w0.tabId, SORRY);
  h.navigate(w1.tabId, SORRY);
  await settle();
  assert.deepStrictEqual([...h.engine().captchaTabIds].sort(), [w0.tabId, w1.tabId].sort());
  h.activated.length = 0;
  h.navigate(w0.tabId, url0); // the first is solved
  await settle();
  assert.ok(h.activated.includes(w1.tabId), "the second CAPTCHA tab is brought forward");
  assert.strictEqual(h.engine().isPaused, true, "still paused for the second one");
});

test("a Description-only answer written 'COMPANY n DESCRIPTION: ...' on one line ends up Classified (the screenshot, end to end)", async () => {
  const h = makeHarness();
  await h.start(await h.create(["A", "B", "C", "D"], { fields: ["description"], batchSize: 4 }));
  await h.answer((items) =>
    ["AI Mode  All  Forums  Images"]
      .concat(items.map((it, i) => (i === 0 ? `COMPANY 1 DESCRIPTION: NONE` : `COMPANY ${i + 1} DESCRIPTION: ${it.company_name} makes bearings.`)))
      .concat(["Ask anything"])
      .join("\n")
  );
  assert.strictEqual(h.byName("A").status, "not_found", "NONE stays not found");
  for (const n of ["B", "C", "D"]) {
    assert.strictEqual(h.byName(n).status, "found", n);
    assert.strictEqual(h.byName(n).description, `${n} makes bearings.`);
  }
  assert.strictEqual(h.project().counts.found, 3);
});
