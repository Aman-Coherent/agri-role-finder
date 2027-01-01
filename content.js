/**
 * content.js - runs on https://www.google.com/search* pages.
 *
 * GET_CURRENT hands this script the batch of companies its tab was claimed
 * for, and background.js's buildPrompt turned all of them into ONE Google
 * query demanding a strict reply, one block per company:
 *
 *   COMPANY 1
 *   DESCRIPTION: <2-3 sentences>
 *   ENTITY: <entity> | ROLES: <role>; <role>
 *   ENTITY: <entity> | ROLES: <role>
 *   COMPANY 2
 *   ...
 *   END OF ANSWERS
 *
 * runBatch() reads that back. Blocks are matched to companies by the number
 * on their "COMPANY <n>" line - text the AI typed, which (unlike an HTML
 * list's auto-generated numbers) is really in the page - so one skipped
 * company doesn't shift every answer after it onto the wrong company. A
 * company with no block is never guessed at.
 *
 * Two places Google can answer, tried in this order:
 *   1. the AI Overview on the normal results page;
 *   2. if there is none, the page's own "AI Mode" tab - clicked, exactly as
 *      a person would. AI Mode is a chat built for long questions, and it
 *      reliably answers this one when the normal page shows "No results
 *      found". (Opening AI Mode directly - &udm=50 in the URL - does NOT
 *      work from an extension: Chrome moves it to a chrome:// page no
 *      extension can read. Clicking the tab on the page is an ordinary page
 *      navigation and stays readable.)
 * Same question, same answer format, same checks either way. If neither
 * answers, the companies are reported "missing" - background.js puts them
 * back in the queue once (they join a later batch) before recording them
 * not_found.
 *
 * This script only reports what the AI wrote. Whether each entity/role is on
 * the list is decided in background.js against taxonomy.js.
 *
 * Reading the page: innerText, and deepText() for answers composed inside
 * shadow roots or folded away - whichever finds more (see bestAnswerText).
 * A folded "Show more" answer is also expanded (expandCollapsedAnswer).
 *
 * NOTE ON AI MODE: this deliberately does not request &udm=50. Chrome
 * intercepts that and renders it on an internal chrome:// page that no
 * extension may read - see buildSearchUrl() in background.js.
 *
 * CAPTCHA handling: hitting one doesn't fail the batch. This script tells
 * background.js (which pauses the whole run and brings this tab to the
 * front) and then just waits - however long it takes - for a human to clear
 * it. It never tries to solve or bypass one. See waitForCaptchaSolved() and
 * background.js's CAPTCHA_WATCHDOG_MS for the give-up backstop. Google's
 * usual CAPTCHA is a separate /sorry/ page this script never runs on at all;
 * background.js catches that one from the tab's URL (handleWorkerTabUrl).
 *
 * If this page load isn't part of an active automation run (e.g. you're
 * just browsing Google yourself), GET_CURRENT returns null and this script
 * does nothing.
 */

(function () {
  // Only the tab's main page runs a batch. Inside a sub-frame of Google's page
  // (an embedded frame with its own /search address) a second copy would see
  // an empty page, report "no answer" or reload, and its empty report could
  // win the race against the real one - the engine keeps the first RESULT it
  // gets for a batch. The manifest no longer injects into sub-frames either;
  // this guards the other way in (chrome.scripting re-injection).
  if (typeof window !== "undefined" && window.top && window.top !== window) return;

  // background.js re-injects this file after a navigation completes (a
  // declarative content_scripts registration can miss a client-side/soft
  // navigation), so the same page can legitimately get two copies. Only the
  // first one should drive the search.
  if (window.__agriRoleFinderBooted) return;
  window.__agriRoleFinderBooted = true;

  // Messages to background.js that don't wait for an answer. When the page is
  // about to reload or navigate (the AI Mode click, a reload, Google's own
  // redirects) the reply channel closes before background.js answers, and an
  // unguarded send then logs "message port closed" / "Receiving end does not
  // exist" on the extension's Errors page every time - harmless, but it buries
  // real errors. If the extension itself was reloaded mid-run the send throws
  // outright; nothing more can be done from this page then either.
  function notify(message) {
    try {
      const pending = chrome.runtime.sendMessage(message);
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch {
      // extension context gone
    }
  }

  // Set to false to silence the diagnostic logs below. They print in the
  // worker tab's OWN console (right-click that tab -> Inspect -> Console) -
  // the only practical way to see why a given batch resolved the way it
  // did: how long it waited, how many company blocks were on the page when
  // it looked, and what it reported back.
  const DEBUG = true;
  function debug(...args) {
    if (DEBUG) console.log("[AgriRoleFinder]", ...args);
  }

  // How long to let the AI's answer stream in. Deliberately generous: each
  // company's answer here is a description plus several entity lines, and
  // giving up early records not_found for companies whose answers were
  // seconds away.
  //
  // HARD CONSTRAINT: the longest wait possible here must stay comfortably
  // BELOW background.js's per-batch watchdog (computeWatchdogMs) plus page
  // load time, or the watchdog fires first and marks the whole in-flight
  // batch not_found before this script ever reports a real answer. If you
  // raise these, raise those too.
  // No overall cap: a big batch's answer is long and takes AI Mode longer to
  // write, and the companies-per-search setting has no maximum.
  const ANSWER_BASE_MS = 60000;
  const ANSWER_PER_ITEM_MS = 20000;
  // The wait is driven by whether the PAGE IS STILL PRODUCING OUTPUT, not by
  // elapsed time: while the text keeps changing the wait keeps going (up to
  // the cap above). How much silence counts as "finished" depends on what is
  // already on the page:
  //
  //   nothing parseable yet -> most likely this query isn't getting an AI
  //     answer at all, so give up on silence fairly quickly.
  //   a PARTIAL answer -> Google is mid-answer and does go quiet for a long
  //     time while researching the next company (measured on the sibling
  //     extension: ~28s between two lines of one answer). Accepting that
  //     pause as "finished" loses every company after it.
  //   every company answered, but no END OF ANSWERS line -> almost certainly
  //     done, the AI just didn't write the end line. A short silence is
  //     enough to be sure the last company's final ENTITY line isn't still
  //     arriving.
  const ANSWER_QUIET_MS = 12000;
  const PARTIAL_QUIET_MS = 45000;
  const COMPLETE_QUIET_MS = 8000;
  // How long a results page may go without ANY sign of an AI answer before it
  // is taken to have none. Google decides on the AI Overview as the page
  // loads - its "AI Overview" panel appears within a few seconds, even while
  // the answer itself is still being written - so a page that has none by
  // now is a plain results page (like a search Google simply didn't answer)
  // and waiting longer only stalls the run. The search is then reloaded once
  // (see runBatch) and, if still nothing, the run moves on.
  const NO_AI_ANSWER_MS = 15000;
  // The same decision when AI Mode can be asked instead (its tab is on the
  // page): nothing is lost by moving on early, so a fully loaded page whose
  // text has settled is left after this much visible time. Any sign of an AI
  // Overview, even an unfinished one, still gets the full patience below.
  const GO_TO_AI_MODE_MS = 3000;
  const GO_TO_AI_MODE_QUIET_MS = 1000;
  // In AI Mode, nothing on the page yet does NOT mean no answer is coming:
  // AI Mode researches first (often 10-40s, with little or no visible text
  // changing) and only then writes. So an empty AI Mode page is given the
  // long "mid-answer" patience instead of ANSWER_QUIET_MS, and the 15s
  // no-answer exit doesn't apply there at all.
  const AI_MODE_EMPTY_QUIET_MS = 45000;
  // An AI Overview panel that is on the page but not finished yet: Google
  // shows its heading and a moving shimmer while it writes, and the shimmer
  // changes nothing in the page's text - so ANSWER_QUIET_MS (12s of no text
  // change) used to read a still-loading overview as "no answer coming" and
  // leave for AI Mode seconds before the overview appeared. While the panel
  // is unfinished (see aiAnswerFinished), only this much silence gives up on
  // it - the same patience as a half-written answer.
  const AI_OVERVIEW_LOADING_QUIET_MS = 45000;
  // Google's answer streaming fires mutations in bursts; re-reading the page on
  // every single one would mean hundreds of full innerText reads a second.
  // Coalesced on a timestamp rather than a timer, because a timer is the one
  // thing that gets throttled in the hidden tabs this has to work in.
  const OBSERVER_COALESCE_MS = 300;
  const POLL_MS = 250;
  // How long this script itself will keep polling a CAPTCHA page waiting
  // for a human to clear it, before giving up and reporting "blocked" on
  // its own. Deliberately much longer than background.js's own
  // CAPTCHA_WATCHDOG_MS (2 min) - that alarm-based watchdog is the real
  // backstop; this is only a last-resort safety net for the rare case that
  // alarm doesn't fire (e.g. the tab was closed and reopened by hand).
  const CAPTCHA_POLL_TIMEOUT_MS = 20 * 60 * 1000;

  // Set while a wait is in progress: calling it ends that wait immediately and
  // reports whatever is on the page. background.js triggers it with REPORT_NOW
  // when a batch nears its watchdog deadline - message delivery still works in
  // a throttled tab even when its timers have effectively stopped, so an
  // answer that did arrive can still be collected rather than written off.
  let nudgeNow = null;

  // Chrome does not draw a page the user can't see - a background tab, or a
  // window that is minimised or completely covered - so Google's AI answer
  // doesn't appear on it until it becomes visible. Judging "no AI answer
  // here" while hidden is judging a page that can't show one: it is how a
  // tab with an AI Overview on its way got sent to AI Mode, the overview then
  // appearing the moment someone looked at the tab. So the "nothing came"
  // rules in waitForAnswer only count time the page was actually visible.
  function isPageHidden() {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }
  // Visible time this page has spent waiting for answers (for diagnostics).
  let visibleMsTotal = 0;

  // --- "Continue with this search?" ---
  //
  // Google AI Mode sometimes shows a box quoting the question and asking you
  // to confirm it ("Malicious queries could result in unsafe or harmful
  // actions" - "No, thank you" / "Yes, continue"). It protects people from
  // links that carry somebody else's question. Here the question is this
  // extension's own, which you started, so it is confirmed for you - but ONLY
  // when everything the box quotes is found in the question that was sent
  // (quotesOwnQuestion). Anything else, or a box a plain click doesn't close,
  // is left for a person: after CONFIRM_GIVE_UP_MS it counts as a blocked page.
  const CONFIRM_SETTLE_MS = 700; // between scrolling it to the end and clicking
  const CONFIRM_CLICK_GAP_MS = 3000;
  const MAX_CONFIRM_CLICKS = 3;
  const CONFIRM_GIVE_UP_MS = 20000;
  let ownQuestion = "";
  let confirmSeenAt = null;
  let confirmClicks = 0;
  let confirmClickedAt = 0;

  function quotesOwnQuestion(boxText, question) {
    const flat = (s) => String(s || "").replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, "");
    const quoted = flat(boxText).match(/"(.*)"/);
    if (!quoted) return false;
    const text = quoted[1].replace(/(\u2026|\.{3})$/, ""); // cut short by Google
    return text.length >= 40 && flat(question).includes(text);
  }

  // The box and its "Yes, continue" button, or null.
  function findConfirmBox() {
    if (!document.body || !/yes, continue/i.test(document.body.innerText || "")) return null;
    for (const button of document.querySelectorAll("button, [role='button']")) {
      if (!/^yes, continue$/i.test((button.innerText || "").replace(/\s+/g, " ").trim())) continue;
      for (let box = button.parentElement; box && box !== document.body; box = box.parentElement) {
        const text = box.innerText || "";
        if (/no, thank you/i.test(text) && /["\u201C]/.test(text)) return { box, button };
      }
    }
    return null;
  }

  // Called on every look at the page. True while the box is being dealt with,
  // when the page behind it must not be judged.
  function handleConfirmBox() {
    const found = findConfirmBox();
    if (!found) {
      confirmSeenAt = null;
      return false;
    }
    const now = Date.now();
    if (confirmSeenAt === null) {
      confirmSeenAt = now;
      debug("Google asks to confirm the question", quotesOwnQuestion(found.box.innerText, ownQuestion) ? "- it is ours" : "- NOT recognised as ours, leaving it");
    }
    if (!quotesOwnQuestion(found.box.innerText, ownQuestion)) return true;
    // "Scroll to the bottom to acknowledge": the button may only work then.
    for (const el of [found.box, ...found.box.querySelectorAll("*")]) {
      if (el.scrollHeight > el.clientHeight + 1) el.scrollTop = el.scrollHeight;
    }
    const { button } = found;
    if (now - confirmSeenAt < CONFIRM_SETTLE_MS || now - confirmClickedAt < CONFIRM_CLICK_GAP_MS) return true;
    if (confirmClicks >= MAX_CONFIRM_CLICKS || button.disabled || button.getAttribute("aria-disabled") === "true") return true;
    confirmClicks++;
    confirmClickedAt = now;
    debug("confirming our own question");
    button.click();
    return true;
  }

  function isConfirmBoxStuck() {
    return confirmSeenAt !== null && Date.now() - confirmSeenAt >= CONFIRM_GIVE_UP_MS && !!findConfirmBox();
  }

  function isBlockedPage() {
    if (location.pathname.startsWith("/sorry/")) return true;
    if (isConfirmBoxStuck()) return true;
    const bodyText = pageText().toLowerCase();
    return (
      bodyText.includes("unusual traffic") ||
      bodyText.includes("detected unusual traffic") ||
      !!document.querySelector("iframe[src*='recaptcha']") ||
      !!document.querySelector("#captcha-form")
    );
  }

  // --- Reading the answer text off the page ---

  // Google renders parts of its answer inside web components, and text inside
  // a shadow root is NOT returned by document.body.innerText - so reading
  // innerText alone can come back empty while the answer is plainly visible on
  // screen. This walks the real composed tree, stepping into every open
  // shadowRoot it meets.
  //
  // Only these force a line break. Everything else (notably <a> and <span>)
  // is treated as inline and kept on the SAME line, so an "ENTITY: x | ROLES:
  // y" line whose values Google wrapped in spans or links stays one line.
  const BLOCK_TAGS = new Set([
    "address", "article", "aside", "blockquote", "br", "dd", "details", "div", "dl", "dt",
    "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
    "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table",
    "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
  ]);

  function deepText(root) {
    let out = "";
    const breakLine = () => {
      if (out && !out.endsWith("\n")) out += "\n";
    };
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const t = (node.textContent || "").replace(/\s+/g, " ");
        if (t.trim()) out += t;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
      const tag = (node.tagName || "").toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return;
      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) breakLine();
      if (node.shadowRoot) walk(node.shadowRoot);
      for (const child of node.childNodes) walk(child);
      if (isBlock) breakLine();
    };
    walk(root);
    return out
      .replace(/[ \t]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  // The primary read is innerText, NOT the tree-walker above, and that choice
  // is load-bearing: innerText is CSS-aware - it breaks lines the way the page
  // actually renders - whereas a hand-rolled walker has to guess from tag
  // names, and Google composes one rendered line out of several nested <div>s
  // styled inline. The sibling extension measured this on the real page:
  // innerText found every answer line; the walker split them apart.
  // deepText() is the second opinion for text innerText cannot see - see
  // bestAnswerText().
  function pageText() {
    if (!document.body) return "";
    const light = document.body.innerText || "";
    return light.trim() ? light : deepText(document.body);
  }

  // The final read of the answer. innerText misses text inside shadow roots,
  // and text Google has folded away behind "Show more" (hidden text is not
  // part of innerText at all); deepText() sees both, but is worse at line
  // breaks. So both are parsed and whichever yields more answered companies
  // wins - innerText on a tie, since its lines are the more reliable.
  function bestAnswerText(expected) {
    const light = pageText();
    if (!document.body) return light;
    const deep = deepText(document.body);
    const score = (t) => answeredCount(parseAnswer(t, expected), expected);
    return score(deep) > score(light) ? deep : light;
  }

  // Google sometimes folds a long AI answer behind a "Show more" control, and
  // the folded part is missing from innerText - for a batch answer that can be
  // every company after the first. Clicking it is an ordinary page control,
  // like scrolling. Only real buttons are clicked, never links (a "Show more"
  // link would navigate the tab away from the answer), each at most once, and
  // only a few per page.
  const EXPAND_LABEL_RE = /^(show more|show all|read more)$/i;
  const MAX_EXPAND_CLICKS = 3;
  let expandClicks = 0;
  function expandCollapsedAnswer() {
    if (expandClicks >= MAX_EXPAND_CLICKS || !document.body) return;
    for (const el of document.querySelectorAll("[role='button'], button, [aria-expanded='false']")) {
      if (el.dataset.arfExpanded || el.closest("a[href]")) continue;
      const label = (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim();
      if (!EXPAND_LABEL_RE.test(label) || el.getAttribute("aria-expanded") === "true") continue;
      el.dataset.arfExpanded = "1";
      expandClicks++;
      debug(`expanding a folded answer ("${label}")`);
      el.click();
      return;
    }
  }

  // The "AI Mode" tab in the results page's own tab row (All, Images, News...).
  // Its link carries udm=50; failing that, any clickable element labelled
  // exactly "AI Mode". Only ever clicked, never navigated to directly - see
  // the header comment.
  function findAiModeTab() {
    if (!document.body) return null;
    const byLink = document.querySelector("a[href*='udm=50']");
    if (byLink) return byLink;
    for (const el of document.querySelectorAll("a, button, [role='link'], [role='tab'], [role='button']")) {
      if ((el.textContent || "").replace(/\s+/g, " ").trim() === "AI Mode") return el;
    }
    return null;
  }

  // How long to wait after clicking the AI Mode tab for Google to switch the
  // page. A real page load ends this script (the next page's copy carries on
  // - see runBatch); if Google switches without one, this same script simply
  // continues on the AI Mode page afterwards.
  const AI_MODE_SWITCH_MS = 3000;

  // Google shows a status line like "Searching..." or "Generating" while its
  // AI answer is still being researched/written - a "not finished yet"
  // signal, never an answer. Only a line that IS such a status counts: the
  // words alone turn up all over an ordinary results page ("loading
  // equipment", "searching for suppliers", a hidden "Loading..." in some
  // widget), and matching them anywhere made the page look busy forever, so a
  // search with no AI answer waited out its full 2-minute limit - twice.
  const STILL_GENERATING_LINE_RE =
    /^[ \t]*(thinking(?: a little longer)?|searching(?: the web)?|generating(?: an? (?:ai )?(?:overview|response|answer))?|loading)[ \t]*(?:\.{3}|…)?[ \t]*$/im;
  function isStillGenerating(text) {
    return STILL_GENERATING_LINE_RE.test(text || "");
  }

  // Google's AI answer panel announces itself with this heading. Its absence
  // (with no parsed answer either) is how a plain results page - no AI
  // answer coming - is told apart from one still being written.
  function hasAiAnswerSign(text) {
    return /\bAI Overview\b/.test(text || "");
  }

  // Google ends a finished AI answer (AI Overview or AI Mode) with this
  // notice; while the answer is still loading it isn't there yet. If Google
  // ever rewords it, the only effect is waiting the longer loading patience
  // (AI_OVERVIEW_LOADING_QUIET_MS) before moving on - never leaving early.
  const AI_ANSWER_DONE_RE = /\bAI responses may include mistakes\b|\bGenerative AI is experimental\b/i;
  function aiAnswerFinished(text) {
    return AI_ANSWER_DONE_RE.test(text || "");
  }

  // Google's own "you've used up your AI answers for now" message, e.g. in AI
  // Mode: "You've reached the request limit for AI responses at the moment.
  // Try again in a little while." That limit is on the whole account, not
  // this search - so it is reported to background.js, which pauses the run
  // and resumes after a cool-down (see handleAiLimited), instead of being
  // treated as "no answer" and writing these companies off.
  const AI_LIMIT_RE = /\b(reached|hit|exceeded)\s+(?:the|your)\s+(?:daily\s+)?(?:request\s+)?limit\s+for\s+AI\b|\brequest\s+limit\s+for\s+AI\s+(?:responses|answers|mode)\b/i;
  function isAiLimited(text) {
    return AI_LIMIT_RE.test(text || "");
  }
  // The same in AI Mode, worded as an offer: "Unlock more AI Mode access. Your
  // usage limit resets at 21:07 GMT+5:30. Upgrade for higher limits ...". It is a
  // notice above the chat, so an answer could still follow: it only counts once
  // nothing has come for USAGE_LIMIT_QUIET_MS. Returns null, or the reset time
  // as Google writes it ("" if there is none).
  const USAGE_LIMIT_QUIET_MS = 8000;
  function usageLimitReset(text) {
    if (!/\busage limit resets\b|\bUnlock more AI Mode access\b/i.test(text || "")) return null;
    const at = text.match(/\busage limit resets (?:at|on|in) ([^\n.]{1,40})/i);
    return at ? at[1].trim() : "";
  }

  // "AI Mode is not currently available on your device or account": Google's
  // page when it won't offer AI Mode on this connection (seen with a VPN in
  // Hong Kong, although Google lists that as supported). Says nothing about the companies. Only looked for
  // on the AI Mode page, so a company's text can't trigger it.
  const AI_UNAVAILABLE_RE = /\bAI Mode (?:is not|isn['\u2019]t) (?:currently )?available\b/i;
  function isAiUnavailable(text) {
    return AI_UNAVAILABLE_RE.test(text || "");
  }

  // --- Parsing the answer ---

  const INVISIBLE_CHARS_RE = new RegExp("[\\u200B\\u200C\\u200D\\uFEFF]", "g");

  // Strips what Google's rendering or the AI's habits glue onto a value:
  // invisible formatting characters, markdown emphasis, leftover bullets,
  // trailing punctuation.
  function clean(raw) {
    return String(raw || "")
      .replace(INVISIBLE_CHARS_RE, "")
      .replace(/\*/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[|:\-–•]+\s*/, "")
      .replace(/[\s|,;]+$/, "");
  }

  // Every value in the prompt's reply template is written in <angle
  // brackets> ("<entity name>", "<role>"), and a real answer never contains
  // them. If Google echoes the query on the page, its template lines are
  // recognised and skipped by this alone.
  function isTemplateValue(raw) {
    return /[<>]/.test(raw || "");
  }

  // The prompt asks for NONE, and mostly gets it, but a generative answer
  // phrases "I don't know" a dozen ways.
  const NO_VALUE_RE =
    /^(none|n\/?a|null|unknown|not\s+(found|known|available|listed|specified|applicable|public|publicly\s+(available|listed|known))|no\s+(information|data|reliable\s+information)(\s+\w+)*)$/i;

  function isNoneValue(raw) {
    const cleaned = clean(raw).replace(/[.!]+$/, "");
    return !cleaned || NO_VALUE_RE.test(cleaned);
  }

  // A line that opens with a label, tolerating whatever Google or the AI puts
  // in front of it: a bullet, a dash, markdown asterisks, a heading "#".
  const LABEL_PREFIX = "^[\\s>#*\\-–•]*";
  const MARKER_RE = new RegExp(`${LABEL_PREFIX}COMPANY\\s*(?:#|no\\.?|number)?\\s*(\\d{1,3})\\b[^\\n]*`, "gim");
  const END_RE = new RegExp(`${LABEL_PREFIX}END\\s+OF\\s+ANSWERS\\b`, "gim");
  const DESCRIPTION_RE = new RegExp(`${LABEL_PREFIX}DESCRIPTION\\s*\\**\\s*:\\s*(.*)$`, "i");
  const ENTITY_RE = new RegExp(`${LABEL_PREFIX}ENTITY\\s*\\**\\s*:\\s*(.*)$`, "i");
  const ROLES_ONLY_RE = new RegExp(`${LABEL_PREFIX}ROLES?\\s*\\**\\s*:\\s*(.*)$`, "i");
  const ROLES_SPLIT_RE = /\|?\s*\**\s*\bROLES?\s*\**\s*:/i;
  const ANY_LABEL_RE = new RegExp(`${LABEL_PREFIX}(COMPANY\\s*#?\\s*\\d|DESCRIPTION\\s*\\**\\s*:|ENTITY\\s*\\**\\s*:|ROLES?\\s*\\**\\s*:|END\\s+OF\\s+ANSWERS)`, "i");

  // Roles are separated by ";", but only OUTSIDE square brackets: each role
  // carries its business type(s) as "Seed Distributor [Distributor]", and an
  // AI that separates several types with ";" instead of "," must not have
  // its role cut in half. The "[...]" itself is kept and passed on as-is -
  // taxonomy.js reads it (splitRoleText).
  function splitRoles(raw) {
    if (!raw || isTemplateValue(raw)) return [];
    const parts = [];
    let depth = 0;
    let current = "";
    for (const ch of raw) {
      if (ch === "[") depth++;
      else if (ch === "]") depth = Math.max(0, depth - 1);
      if (ch === ";" && depth === 0) {
        parts.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    parts.push(current);
    return parts.map(clean).filter((r) => r && !isNoneValue(r) && !isTemplateValue(r));
  }

  // Reads one company's block (the text between its COMPANY line and the
  // next). `answered` means the AI wrote at least one real DESCRIPTION or
  // ENTITY line for it, even if that line said NONE - an explicit "I don't
  // know" is a finished answer, not a missing one.
  function parseBlock(body) {
    const lines = body.split(/\n/);
    const block = { description: null, entities: [], answered: false };
    let descriptionOpen = false;
    let lastEntity = null;
    for (const line of lines) {
      const desc = line.match(DESCRIPTION_RE);
      if (desc) {
        if (isTemplateValue(desc[1])) continue;
        block.answered = true;
        lastEntity = null;
        if (!block.description && !isNoneValue(desc[1])) {
          block.description = clean(desc[1]);
          descriptionOpen = true;
        }
        continue;
      }
      const ent = line.match(ENTITY_RE);
      if (ent) {
        descriptionOpen = false;
        if (isTemplateValue(ent[1])) continue;
        block.answered = true;
        const [entityPart, rolesPart] = ent[1].split(ROLES_SPLIT_RE);
        const entity = clean(entityPart);
        if (!entity || isNoneValue(entity)) {
          lastEntity = null;
          continue;
        }
        lastEntity = { entity, roles: splitRoles(rolesPart) };
        block.entities.push(lastEntity);
        continue;
      }
      const rolesOnly = line.match(ROLES_ONLY_RE);
      if (rolesOnly) {
        // "ROLES:" rendered onto its own line under the ENTITY it belongs to.
        descriptionOpen = false;
        if (lastEntity && !lastEntity.roles.length) lastEntity.roles = splitRoles(rolesOnly[1]);
        continue;
      }
      // A description the AI broke over several lines: keep the following
      // plain lines, but only up to the first ENTITY line (see the check in
      // parseAnswer) - anything later in a block is page furniture.
      if (descriptionOpen && line.trim() && !ANY_LABEL_RE.test(line)) {
        block._descriptionTail = (block._descriptionTail || "") + " " + line;
      }
    }
    // Only an entity line proves the description ended where we think it
    // did; without one, the "tail" may just be Google's footer.
    if (block._descriptionTail && block.entities.length) {
      block.description = clean(`${block.description} ${block._descriptionTail}`);
    }
    delete block._descriptionTail;
    return block;
  }

  // Parses the whole page. Returns { blocks: Map<number, block>, ended }.
  //
  // Blocks are keyed by the number on their COMPANY line. If a number shows
  // up twice (the AI restarted, or Google rendered a draft and a final
  // answer), the first block that actually has an answer wins.
  //
  // `ended` requires END OF ANSWERS to appear AFTER the last COMPANY line, so
  // an echo of the prompt (which also contains those words, and always sits
  // above the answer) can never count as the end of the answer.
  //
  // If the AI ignored the COMPANY lines entirely, there's one narrow
  // fallback: exactly as many DESCRIPTION lines as companies are matched in
  // order. Any other count is too ambiguous to pair safely.
  // The reader expects each label on its own line, as the reply format asks:
  //   COMPANY 2
  //   DESCRIPTION: ...
  // But the AI sometimes runs them together - with Description only, AI Mode
  // writes each company on ONE line ("COMPANY 2 DESCRIPTION: ..."), and every
  // such company was read as "no answer" although the answer was on screen.
  // This puts each label back on its own line first.
  //   - Only from the first real "COMPANY <digit>" on: the copy of the
  //     question Google may show above the answer (which itself says
  //     "write DESCRIPTION: NONE ...") is left exactly as it is.
  //   - Only the UPPER-CASE labels, exactly as the format writes them, so
  //     ordinary words in a description ("a company 3 times larger", "its
  //     product description: ...") are never split.
  const ANSWER_START_RE = /COMPANY\s*#?\s*\d{1,3}\b/;
  const RUN_TOGETHER_RE =
    /([^\n])[ \t]*(?=\*{0,2}(?:COMPANY\s*#?\s*\d{1,3}\b|DESCRIPTION\s*\*{0,2}\s*:|ENTITY\s*\*{0,2}\s*:|END\s+OF\s+ANSWERS\b))/g;
  function splitRunTogetherLabels(text) {
    const start = text.search(ANSWER_START_RE);
    if (start < 0) return text;
    const before = text.slice(0, start);
    const lineBreak = before && !before.endsWith("\n") ? "\n" : "";
    return before.replace(/[ \t]+$/, "") + lineBreak + text.slice(start).replace(RUN_TOGETHER_RE, "$1\n");
  }

  function parseAnswer(rawText, expected) {
    const text = splitRunTogetherLabels(rawText);
    const markers = [...text.matchAll(MARKER_RE)].map((m) => ({
      num: Number(m[1]),
      start: m.index,
      bodyStart: m.index + m[0].length,
    }));
    const blocks = new Map();
    let ended = false;

    if (markers.length) {
      const endMatches = [...text.matchAll(END_RE)];
      const lastStart = markers[markers.length - 1].start;
      const endAfter = endMatches.find((m) => m.index > lastStart);
      ended = !!endAfter;
      markers.forEach((m, i) => {
        const next = i + 1 < markers.length ? markers[i + 1].start : endAfter ? endAfter.index : text.length;
        const block = parseBlock(text.slice(m.bodyStart, next));
        const existing = blocks.get(m.num);
        if (!existing || (!existing.answered && block.answered)) blocks.set(m.num, block);
      });
      return { blocks, ended };
    }

    const lines = text.split(/\n/);
    const starts = [];
    lines.forEach((line, i) => {
      const d = line.match(DESCRIPTION_RE);
      if (d && !isTemplateValue(d[1])) starts.push(i);
    });
    if (starts.length === expected) {
      starts.forEach((s, i) => {
        const end = i + 1 < starts.length ? starts[i + 1] : lines.length;
        blocks.set(i + 1, parseBlock(lines.slice(s, end).join("\n")));
      });
      ended = END_RE.test(text);
      END_RE.lastIndex = 0;
    }
    return { blocks, ended };
  }

  function answeredCount(parsed, expected) {
    let n = 0;
    for (let k = 1; k <= expected; k++) {
      const b = parsed.blocks.get(k);
      if (b && b.answered) n++;
    }
    return n;
  }

  async function waitFor(conditionFn, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const result = conditionFn();
      if (result) return result;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    return null;
  }

  // Waits for Google to finish answering. The rule is "keep waiting while the
  // page is still producing output", NOT "wait N seconds and hope".
  //
  // Returns:
  //   "ready"   - readyFn(text) is satisfied. Returns the instant that's true,
  //               so a fast answer is never made to wait.
  //   "settled" - the page went quiet for quietMsFn(text) and isn't showing a
  //               "Searching..." indicator: as complete as it's going to get.
  //   "no_ai"   - NO_AI_ANSWER_MS passed and noAnswerFn(text) says the page
  //               shows no sign of an AI answer at all.
  //   "error"   - Google itself reported a failure.
  //   "blocked" - a CAPTCHA appeared mid-wait.
  //   "nudged"  - background.js asked for an immediate report (REPORT_NOW).
  //   "timeout" - hit the hard cap while still changing. Rare by design.
  //
  // DRIVEN BY MUTATIONOBSERVER, NOT BY A TIMER LOOP. Worker tabs run hidden,
  // and Chrome throttles timers in hidden tabs to about once a MINUTE after a
  // few minutes - but a MutationObserver still fires when the DOM changes, so
  // it is what actually notices the answer arriving. The interval below is
  // only a coarse backstop for the give-up paths, where being late costs
  // nothing.
  function waitForAnswer(readyFn, quietMsFn, noAnswerFn, maxMs, canAskAiModeFn = () => false) {
    return new Promise((resolve) => {
      let settled = false;
      let lastLength = -1;
      let lastCheckAt = 0;
      // Visible time only: added up between checks while the page is
      // visible (see isPageHidden). Silence and "no AI answer yet" are
      // measured on this clock, so a hidden page is never judged empty.
      let visibleMs = 0;
      let visibleAtLastChange = 0;
      let lastTickAt = Date.now();
      const tickVisible = () => {
        const now = Date.now();
        if (!isPageHidden()) {
          visibleMs += now - lastTickAt;
          visibleMsTotal += now - lastTickAt;
        }
        lastTickAt = now;
      };

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        tickVisible();
        if (typeof document.removeEventListener === "function") document.removeEventListener("visibilitychange", check);
        observer.disconnect();
        clearInterval(backstop);
        clearTimeout(cap);
        nudgeNow = null;
        resolve(outcome);
      };

      const check = () => {
        if (settled) return;
        if (isBlockedPage()) return finish("blocked");
        if (handleConfirmBox()) {
          // Time behind the box isn't time the answer had to appear.
          lastTickAt = Date.now();
          visibleAtLastChange = visibleMs;
          return;
        }
        expandCollapsedAnswer();
        const text = pageText();
        if (/something went wrong/i.test(text)) return finish("error");
        if (isAiLimited(text)) return finish("ai_limit");
        if (readyFn(text)) return finish("ready");
        tickVisible();
        if (noAnswerFn === isAiUnavailable ? noAnswerFn(text) : visibleMs >= NO_AI_ANSWER_MS && noAnswerFn(text)) return finish("no_ai");
        if (text.length !== lastLength) {
          lastLength = text.length;
          visibleAtLastChange = visibleMs;
        } else if (!isStillGenerating(text)) {
          const quietMs = visibleMs - visibleAtLastChange;
          if (quietMs >= quietMsFn(text)) return finish("settled");
          const loaded = document.readyState !== "loading" && document.readyState !== "interactive";
          if (
            loaded && visibleMs >= GO_TO_AI_MODE_MS && quietMs >= GO_TO_AI_MODE_QUIET_MS &&
            noAnswerFn(text) && canAskAiModeFn()
          ) return finish("no_ai");
        }
      };

      const observer = new MutationObserver(() => {
        const now = Date.now();
        if (now - lastCheckAt < OBSERVER_COALESCE_MS) return;
        lastCheckAt = now;
        check();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });

      const backstop = setInterval(check, POLL_MS);
      // Becoming visible is exactly when a held-back answer gets drawn - look
      // straight away rather than at the next (possibly throttled) tick.
      if (typeof document.addEventListener === "function") document.addEventListener("visibilitychange", check);
      // The overall cap is on real time, so a page that stays hidden for
      // good still ends its wait.
      const cap = setTimeout(() => finish("timeout"), maxMs);
      nudgeNow = () => finish("nudged");
      check();
    });
  }

  // Tells background.js a CAPTCHA showed up (it pauses the run and brings
  // this tab to the front for you), then just waits for it to clear.
  // Returns true once isBlockedPage() goes false, or false if
  // CAPTCHA_POLL_TIMEOUT_MS is exceeded with nobody solving it.
  //
  // This only returns at all if the CAPTCHA clears *without* the page
  // navigating away. The far more common case - Google's /sorry/ page
  // redirecting back to the results once solved - is a real navigation,
  // which tears down this script; a fresh instance then runs on the reloaded
  // page and picks the search back up (GET_CURRENT still hands it the same
  // batch). Either way the search continues normally.
  async function waitForCaptchaSolved(batchToken) {
    notify({ type: "CAPTCHA_DETECTED", batchToken });
    return waitFor(() => !isBlockedPage(), CAPTCHA_POLL_TIMEOUT_MS);
  }

  // The background engine waits for exactly one RESULT message per claimed
  // batch; if this script throws before sending one, that worker would be
  // stuck until its watchdog fired. run() is the outer guard: whatever
  // runInner() does, something always gets reported back.
  async function run() {
    let current = null;
    try {
      current = await chrome.runtime.sendMessage({ type: "GET_CURRENT" });
      if (!current || !Array.isArray(current.items) || !current.items.length) return; // not part of an active run - don't touch the page
      await runInner(current);
    } catch (err) {
      console.error("Agri Role Finder: content script error, reporting no answer instead of hanging", err);
      try {
        if (current && current.batchToken && Array.isArray(current.items)) {
          notify({
            type: "RESULT",
            batchToken: current.batchToken,
            // "missing", not not_found: a script error says nothing about
            // the companies, so they get their normal second try.
            results: current.items.map((it) => ({ itemId: it.itemId, status: "missing" })),
          });
        }
      } catch {
        // Extension context itself is gone (e.g. reloaded mid-run) -
        // nothing more we can do from here.
      }
    }
  }

  // Reports every company in the batch as "blocked" - used when a CAPTCHA was
  // never cleared, so they land in needs_review.csv for a manual look instead
  // of being mislabelled not_found.
  function reportAllBlocked(items, batchToken) {
    notify({
      type: "RESULT",
      batchToken,
      results: items.map((it) => ({ itemId: it.itemId, status: "blocked" })),
    });
  }

  async function runInner(current) {
    const { batchToken, items } = current;
    ownQuestion = current.question || "";

    // Checked synchronously rather than by polling: this runs in a hidden
    // background tab whose timers Chrome throttles, so a short poll here
    // could really cost up to a minute of every search. A CAPTCHA appearing
    // later is caught by the mutation-driven check inside waitForAnswer.
    if (isBlockedPage()) {
      const solved = await waitForCaptchaSolved(batchToken);
      if (!solved) {
        reportAllBlocked(items, batchToken);
        return;
      }
    }
    // aiModeAllowed is false while AI Mode is resting after Google's AI
    // limit was hit there (see handleAiLimited in background.js).
    await runBatch(items, batchToken, { aiModeAllowed: current.aiModeAllowed !== false });
  }

  async function runBatch(items, batchToken, opts = {}) {
    const aiModeAllowed = opts.aiModeAllowed !== false;
    const n = items.length;
    // Remembered per tab across page loads (sessionStorage), so the page
    // that loads after the AI Mode tab is clicked knows it is the AI Mode
    // step - and so a batch only ever tries AI Mode once.
    const aiModeKey = `arfAiMode_${batchToken}`;
    const inAiMode = sessionStorage.getItem(aiModeKey) === "1";
    const waitMs = ANSWER_BASE_MS + ANSWER_PER_ITEM_MS * n;
    const started = Date.now();
    const readyFn = (text) => {
      const parsed = parseAnswer(text, n);
      return parsed.ended && answeredCount(parsed, n) === n;
    };
    const quietMsFn = (text) => {
      const answered = answeredCount(parseAnswer(text, n), n);
      if (answered === n) return COMPLETE_QUIET_MS;
      if (answered > 0) return PARTIAL_QUIET_MS;
      if (inAiMode) return usageLimitReset(text) !== null ? USAGE_LIMIT_QUIET_MS : AI_MODE_EMPTY_QUIET_MS;
      // An AI Overview is on the page but hasn't finished: it is loading.
      if (hasAiAnswerSign(text) && !aiAnswerFinished(text)) return AI_OVERVIEW_LOADING_QUIET_MS;
      // No AI Overview at all, or one that finished without our format.
      return ANSWER_QUIET_MS;
    };
    const noAnswerFn = inAiMode
      ? isAiUnavailable
      : (text) => !hasAiAnswerSign(text) && answeredCount(parseAnswer(text, n), n) === 0;
    const canAskAiModeFn = () => !inAiMode && aiModeAllowed && !!findAiModeTab();
    let outcome = await waitForAnswer(readyFn, quietMsFn, noAnswerFn, waitMs, canAskAiModeFn);

    // A CAPTCHA that appeared mid-wait: hand it to a human, then give the
    // answer another full wait if it clears, rather than throwing the batch
    // away over an interruption that has since been resolved.
    // Google's AI answer limit: not this batch's fault, and nothing to be
    // read until it lifts. Hand it to background.js and stop - no reload, no
    // AI Mode click, nothing counted against the companies. Where it showed
    // decides what happens next: in AI Mode, only AI Mode rests and the run
    // carries on with AI Overviews; on the results page itself (AI Overviews
    // limited too), the run pauses.
    if (outcome === "ai_limit" || (outcome !== "ready" && isAiLimited(pageText()))) {
      const where = inAiMode ? "ai_mode" : "results";
      debug(`runBatch: Google's AI request limit reached (${where})`);
      notify({ type: "AI_LIMITED", batchToken, where });
      return;
    }

    if (outcome === "blocked") {
      const solved = await waitForCaptchaSolved(batchToken);
      if (!solved) {
        reportAllBlocked(items, batchToken);
        return;
      }
      outcome = await waitForAnswer(readyFn, quietMsFn, noAnswerFn, waitMs, canAskAiModeFn);
    }

    expandCollapsedAnswer();
    const answerText = bestAnswerText(n);
    const parsed = parseAnswer(answerText, n);
    const answered = answeredCount(parsed, n);

    const resetsAt = answered === 0 && inAiMode ? usageLimitReset(answerText) : null;
    if (resetsAt !== null) {
      debug(`runBatch: AI Mode's usage limit is reached (resets at ${resetsAt || "?"})`);
      notify({ type: "AI_LIMITED", batchToken, where: "ai_mode", resetsAt });
      return;
    }

    if (answered === 0 && inAiMode && isAiUnavailable(answerText)) {
      debug("runBatch: Google says AI Mode is not available here");
      notify({ type: "AI_UNAVAILABLE", batchToken, where: "ai_mode" });
      return;
    }

    // Nothing at all came back on the normal results page: ask AI Mode, by
    // clicking its tab - once per batch. The engine is told first, so its
    // stuck-tab timer allows the AI Mode answer a full window of its own.
    //
    // Only a completely empty answer triggers this. If even one company
    // parsed, that data is reported immediately instead - asking again would
    // re-ask the whole batch and could come back worse, and the engine only
    // accepts one RESULT per batch.
    if (answered === 0 && !inAiMode && aiModeAllowed) {
      const aiModeTab = findAiModeTab();
      if (aiModeTab) {
        sessionStorage.setItem(aiModeKey, "1");
        debug(`runBatch: no AI Overview (outcome ${outcome}) for ${n} companies - opening the AI Mode tab`);
        notify({ type: "RETRY_SEARCH", batchToken });
        aiModeTab.click();
        // A page load ends this script here; the AI Mode page's own copy
        // runs the AI Mode step. If Google switched without one, carry on.
        await new Promise((r) => setTimeout(r, AI_MODE_SWITCH_MS));
        await runBatch(items, batchToken, opts);
        return;
      }
    }

    // Still nothing, and no AI Mode tab to try (or AI Mode already tried and
    // came back empty on a first load): reload the exact same page ONCE -
    // Google frequently answers on a second attempt. If the retry is also
    // empty, every company is reported "missing" below and the run moves on
    // (background.js gives each one more try in a later batch).
    if (answered === 0) {
      const retryKey = `arfBatchRetried_${batchToken}`;
      if (sessionStorage.getItem(retryKey) !== "1") {
        sessionStorage.setItem(retryKey, "1");
        debug(`runBatch: no answer at all (outcome ${outcome}, ${inAiMode ? "AI Mode" : "results page"}) for ${n} companies - reloading once`);
        // Re-arm the watchdog first: a second full wait would otherwise run
        // past the deadline armed for the first one.
        notify({ type: "RETRY_SEARCH", batchToken });
        location.reload();
        return; // this script instance is about to be torn down by the reload
      }
      // Neither an AI Overview nor an AI Mode tab, twice: probably no AI answers
      // are offered here at all. background.js decides (handleAiUnavailable).
      if (!inAiMode && aiModeAllowed && !hasAiAnswerSign(answerText) && !/\bAI Mode\b/.test(answerText) && !findAiModeTab()) {
        debug("runBatch: no AI Overview and no AI Mode tab on the page");
        notify({ type: "AI_UNAVAILABLE", batchToken, where: "no_tab" });
        return;
      }
      debug(`runBatch: retry also came back empty - reporting ${n} missing and moving on`);
    }

    // No AI Overview, and AI Mode is resting (Google's AI limit): these
    // companies never got their AI Mode chance, so they are "deferred" -
    // background.js holds them back, uncounted, until AI Mode is available
    // again - rather than "missing", which would count a try against them.
    const deferForAiMode = answered === 0 && !inAiMode && !aiModeAllowed;
    const results = items.map((it, idx) => {
      const block = parsed.blocks.get(idx + 1);
      if (deferForAiMode) return { itemId: it.itemId, status: "deferred" };
      // No block at all: the AI skipped this company. That is "missing" (try
      // again later), unlike an explicit NONE answer, which is final.
      if (!block || !block.answered) return { itemId: it.itemId, status: "missing" };
      return {
        itemId: it.itemId,
        // background.js re-derives this from what survives its own checks.
        status: block.entities.length ? "found" : "not_found",
        description: block.description,
        entities: block.entities,
      };
    });

    debug("runBatch", {
      companies: n,
      outcome,
      waitedMs: Date.now() - started,
      answered,
      endLineSeen: parsed.ended,
      answeredBy: inAiMode ? "AI Mode" : "AI Overview",
      aiAnswerOnPage: hasAiAnswerSign(answerText),
      aiAnswerFinished: aiAnswerFinished(answerText),
      visibleSeconds: Math.round(visibleMsTotal / 1000),
      hiddenNow: isPageHidden(),
      pageTextLength: answerText.length,
      results,
    });
    // "Google showed no AI answer at all" is not a sign that anything is
    // broken - the page loaded fine - so background.js doesn't count it
    // towards pausing the run (see emptyStreakPatch). Decided from the page
    // itself, not from which exit ended the wait: a static page with no AI
    // panel usually goes quiet (12s) before NO_AI_ANSWER_MS (15s) is reached.
    // AI Mode has no "AI Overview" heading, so an empty AI Mode page counts
    // here too.
    const noAiAnswer = answered === 0 && !hasAiAnswerSign(answerText);
    // answeredBy lets background.js tell an AI Mode answer (AI Mode works
    // again - reset its cool-down) from an AI Overview one.
    notify({
      type: "RESULT", batchToken, results, noAiAnswer, answeredBy: inAiMode ? "ai_mode" : "ai_overview",
      // How the page looked when it was read - so if a batch still goes wrong,
      // the service worker's log shows whether the page was ever visible.
      diag: { outcome, visibleMs: Math.round(visibleMsTotal), hiddenNow: isPageHidden(), aiOnPage: hasAiAnswerSign(answerText), aiFinished: aiAnswerFinished(answerText) },
    });
  }

  // Exposed for the offline parser tests only (see tests/). In the extension
  // this script is never loaded as a module, so this branch never runs.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { parseAnswer, parseBlock, answeredCount, waitForAnswer, isStillGenerating, hasAiAnswerSign, aiAnswerFinished, isAiLimited, isAiUnavailable, findAiModeTab, runBatch, quotesOwnQuestion };
    return;
  }

  // background.js sends this when a batch is nearing its watchdog deadline
  // with nothing reported yet. In a hidden/minimised tab the timers that would
  // normally end the wait may be throttled to a crawl - but message delivery
  // is not, so this is the reliable way to say "stop waiting and tell me what
  // you've got", which beats letting the watchdog write the batch off.
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== "REPORT_NOW") return;
    const waiting = typeof nudgeNow === "function";
    debug("REPORT_NOW received", waiting ? "- ending the wait now" : "- not currently waiting");
    if (waiting) nudgeNow();
    sendResponse({ waiting });
  });

  run();
})();
