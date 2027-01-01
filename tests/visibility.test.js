// Pages Chrome isn't drawing (a background tab, a minimised or fully covered
// window), sub-frames, and messages sent as a page navigates away.
// Real content.js, fake page and clock - nothing contacts Google.
const nodeTest = require("node:test");
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn);
const assert = require("node:assert");
const { makeClock, loadPage, setHidden } = require("./page-harness.js");

const ITEMS = [{ itemId: "r0" }, { itemId: "r1" }, { itemId: "r2" }];
const NO_OVERVIEW = "AI Mode  All  Images  News\nResults about something else";
const ANSWER = "AI Overview\n" + [1, 2, 3]
  .map((i) => `COMPANY ${i}\nDESCRIPTION: Company ${i} sells seeds.\nENTITY: Seeds & biologicals | ROLES: Seed Distributor [Distributor]`)
  .join("\n") + "\nEND OF ANSWERS\nAI responses may include mistakes. Learn more";

test("a hidden page is never judged to have 'no AI Overview' - it isn't sent to AI Mode while nobody can see it", async () => {
  const clock = makeClock();
  const page = { text: NO_OVERVIEW, hidden: true, clicks: 0 };
  page.aiModeTab = { onClick: () => page.clicks++ };
  const loaded = loadPage(clock, page, new Map());
  loaded.api.runBatch(ITEMS, "b_1");
  await clock.advance(60000); // a whole minute hidden
  assert.strictEqual(page.clicks, 0, "not sent to AI Mode while hidden");
  assert.strictEqual(loaded.reloads.count, 0);
  assert.strictEqual(loaded.sent.length, 0);
});

test("the AI Overview drawn the moment the tab becomes visible is read - the reported bug", async () => {
  const clock = makeClock();
  const page = { text: NO_OVERVIEW, hidden: true, clicks: 0 };
  page.aiModeTab = { onClick: () => page.clicks++ };
  const loaded = loadPage(clock, page, new Map());
  loaded.api.runBatch(ITEMS, "b_1");
  await clock.advance(30000); // hidden: Chrome isn't drawing the overview
  page.text = ANSWER; // someone looks at the tab: it gets drawn...
  setHidden(page, false); // ...as it becomes visible
  await clock.advance(1000);
  assert.strictEqual(page.clicks, 0, "AI Mode never clicked");
  const result = loaded.sent.find((m) => m.type === "RESULT");
  assert.ok(result, "the AI Overview was read");
  assert.deepStrictEqual(result.results.map((r) => r.status), ["found", "found", "found"]);
});

test("once visible, a page with no AI Overview still moves on to AI Mode after about 3 visible seconds", async () => {
  const clock = makeClock();
  const page = { text: NO_OVERVIEW, hidden: true, clicks: 0 };
  page.aiModeTab = { onClick: () => page.clicks++ };
  const loaded = loadPage(clock, page, new Map());
  loaded.api.runBatch(ITEMS, "b_1");
  await clock.advance(40000);
  setHidden(page, false);
  await clock.advance(2000);
  assert.strictEqual(page.clicks, 0, "2 visible seconds: still waiting");
  await clock.advance(7000);
  assert.strictEqual(page.clicks, 1, "after about 3 visible seconds: AI Mode");
});

test("a page that stays hidden for good still ends its wait at the overall limit (a run can't hang)", async () => {
  const clock = makeClock();
  const page = { text: NO_OVERVIEW, hidden: true, clicks: 0 };
  page.aiModeTab = { onClick: () => page.clicks++ };
  const loaded = loadPage(clock, page, new Map());
  loaded.api.runBatch(ITEMS, "b_1");
  await clock.advance(60000 + 3 * 20000 + 5000); // the limit for 3 companies is 60s + 20s each
  assert.ok(page.clicks === 1 || loaded.reloads.count === 1 || loaded.sent.length > 0, "the wait ended");
});

test("the page reader does nothing inside a sub-frame - only the tab's main page runs a batch", () => {
  const clock = makeClock();
  const subFrameWindow = { top: { other: true } }; // window.top is a different window
  const loaded = loadPage(clock, { text: ANSWER }, new Map(), { window: subFrameWindow });
  assert.strictEqual(loaded.api.runBatch, undefined, "nothing set up in the sub-frame");
});

test("messages sent as the page navigates away never surface as errors", async () => {
  const clock = makeClock();
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    const page = { text: ANSWER };
    // Chrome's reply when the page reloads/navigates before background.js answers.
    const loaded = loadPage(clock, page, new Map(), {
      sendMessage: () => Promise.reject(new Error("The message port closed before a response was received.")),
    });
    loaded.api.runBatch(ITEMS, "b_1");
    await clock.advance(2000);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepStrictEqual(unhandled, []);
});

test("the result carries how the page looked when it was read", async () => {
  const clock = makeClock();
  const page = { text: ANSWER };
  const loaded = loadPage(clock, page, new Map());
  loaded.api.runBatch(ITEMS, "b_1");
  await clock.advance(1000);
  const result = loaded.sent.find((m) => m.type === "RESULT");
  assert.strictEqual(result.diag.hiddenNow, false);
  assert.strictEqual(result.diag.aiOnPage, true);
  assert.strictEqual(result.diag.aiFinished, true);
  assert.strictEqual(result.diag.outcome, "ready");
});
