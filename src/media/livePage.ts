import type { Browser, BrowserContext, Page } from "playwright-core";
import type { PageEditPlan } from "../types.js";

/**
 * The before/after of a page edit, photographed on the page itself.
 *
 * An `update_pages` issue already carries the page, the line on it today, and
 * the copy to paste. What it cannot do in text is show what the page looks
 * like with the edit in it, which is the first question anybody asked to make
 * the edit has. So the real page is opened in a headless browser,
 * photographed, the proposed copy is put into that browser's own copy of the
 * document, and the page is photographed again. Two PNGs of posthog.com as a
 * visitor sees it: sidebar, header, typography, everything.
 *
 * The copy the second shot adds is highlighted, and only in the second shot.
 * The two pictures are otherwise a page of prose next to the same page of
 * prose, and a reader flicking between them should not have to hunt for the
 * sentence that moved.
 *
 * The mark covers what the edit adds and nothing else. A rewrite commonly
 * keeps part of the copy it replaces, quoting the sentence that is still true
 * before the one the launch makes necessary, and marking the lot would tell a
 * reader the page's own words are the recommendation. So the copy is compared
 * with the paragraph as it reads today and only the sentences that are not
 * already there are marked.
 *
 * **Nothing is published by any of this.** The edit lives in one browser tab's
 * in-memory DOM for the second or two between the two screenshots, and the tab
 * is thrown away. No form is submitted, no request is made to posthog.com
 * beyond the GET that loads the page, and the copy to paste is still the
 * instruction the issue carries. The caption on the after shot says so,
 * because a reader seeing their own page with words they have not written on
 * it deserves to be told which of the two is real.
 *
 * The stored corpus is still what the claim is *checked* against: the evidence
 * gate runs long before this, on the same text the analyst read. This only
 * decides what the picture is of. When the quoted line is on the stored page
 * but not on the live one, that is worth knowing rather than worth papering
 * over – the capture reports it and the issue says so.
 *
 * Every path here gives up quietly. No browser, a page that will not load, a
 * challenge page, a line that is not there any more: each costs the picture
 * and none of them costs the issue, which says the same thing in words.
 */

/** What one page's capture produced, or why it produced nothing. */
export type CaptureResult =
  | { status: "captured"; before: Buffer; after: Buffer }
  /** The quoted line is not on the live page. The corpus, and maybe the action, is stale. */
  | { status: "missing" }
  | { status: "skipped"; reason: string };

export interface CaptureOptions {
  /** The same honest agent string the rest of the app fetches with. */
  userAgent: string;
}

/**
 * Desktop, because the compare pages are read on one and the sidebar is half
 * of what makes the shot look like posthog.com rather than a card. Twice the
 * pixels so the type is sharp on the display somebody reviews the issue on.
 */
export const VIEWPORT = { width: 1_280, height: 900 } as const;

/**
 * A grown window for an edit that adds more prose than the shot had room for.
 * Once, and no further: past this the paragraph is small in a tall page and
 * the PNG is a megabyte of whitespace.
 */
const MAX_VIEWPORT_HEIGHT = 1_800;

/** A page that has not answered in this long is not going to be in the picture. */
const NAVIGATION_TIMEOUT_MS = 20_000;

/**
 * How long the document has to stop changing before anything is marked on it.
 *
 * posthog.com is server-rendered and then hydrated, and hydration throws away
 * the nodes the server sent about a second after `domcontentloaded`. Anything
 * written onto the page before that – the attribute marking the paragraph to
 * edit, most of all – goes with them, and the after shot comes back empty
 * having been taken of a page that no longer had the mark on it. Waiting for
 * the DOM to go quiet is also what makes the pair comparable: a before shot of
 * the server's markup next to an after shot of React's is two pictures of two
 * pages.
 */
const QUIET_MS = 600;

/** And how long to wait for that quiet before taking the page as it is. */
const SETTLE_TIMEOUT_MS = 8_000;

/** The titles a bot check serves instead of the page. Nothing to photograph. */
const CHALLENGE_TITLE = /just a moment|attention required|checking your browser/i;

/**
 * What a third party is allowed to contribute to the picture: things that are
 * on it. A screenshot missing the page's webfont or with a broken-image icon
 * where a product screenshot goes is not what the page looks like.
 */
const PASSIVE_RESOURCES = new Set(["image", "font", "stylesheet", "media"]);

/** Everything the two screenshots have to agree on, passed into the page. */
export interface StageInput {
  action: "locate" | "apply" | "restore";
  /** The copy on the page today, verbatim, as the evidence gate checked it. */
  oldLine: string;
  proposedText: string;
  mode: "replace" | "insert";
  /**
   * Where the window was scrolled for the before shot. The after has to be
   * taken from the same offset or the pair is two pictures of two places.
   */
  scrollY?: number;
  /**
   * And where the element that actually scrolls was, for a page that scrolls
   * inside itself rather than scrolling the window. Zero when the window is
   * the thing that scrolls.
   */
  scrollTop?: number;
}

export type StageOutcome =
  | {
      status: "ok";
      /** Where the window ended up, for the next shot to match. */
      scrollY: number;
      /** And where the page's own scrolling element ended up, if it has one. */
      scrollTop: number;
      /** How far the edited copy runs past the bottom of the window, in CSS pixels. */
      overflowBy: number;
    }
  /** The folded line is nowhere on the page. */
  | { status: "missing" }
  /** The line is on the page but spread across two blocks, so there is no one paragraph to edit. */
  | { status: "split" }
  | { status: "failed"; reason: string };

/**
 * Find the quoted line on the page, put the proposed copy in its place, and
 * scroll to it. Runs **inside the browser**, so it is one self-contained
 * function with no imports: Playwright ships its source into the page.
 *
 * Located by its text and never by a CSS selector. posthog.com is redesigned,
 * renamed and re-classed continually and the sentence on it is the thing this
 * bot actually quoted, so the sentence is what is looked for. The same folding
 * the evidence gate uses – letters and digits, lowercased – means a curly
 * apostrophe or a collapsed run of spaces is not a miss.
 *
 * Self-contained to the last line, constants included: what reaches the
 * browser is this function's own source, so anything it reads from the module
 * around it is a `ReferenceError` in the page. {@link stageExpression} is how
 * it gets there.
 */
function stagePageEdit(input: StageInput): StageOutcome {
  const MARKER = "data-happenings-edit";
  const INSERTED = "data-happenings-inserted";
  const HIGHLIGHT = "data-happenings-highlight";
  const SCROLLER = "data-happenings-scroller";
  const BLOCKS = "p, li, td, th, h1, h2, h3, h4, h5, h6, blockquote, dd";
  /** How far down the window the edited paragraph is parked. */
  const SCROLL_FRACTION = 0.25;
  const store = window as unknown as { __happeningsOriginal?: string };

  /** Every letter and digit in a string, lowercased, and where each came from. */
  function fold(text: string): { folded: string; at: number[] } {
    let folded = "";
    const at: number[] = [];
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!.toLowerCase();
      if ((char >= "a" && char <= "z") || (char >= "0" && char <= "9")) {
        folded += char;
        at.push(index);
      }
    }
    return { folded, at };
  }

  /** Where a quoted line sits in a string, compared on letters and digits only. */
  function span(haystack: string, needle: string): [number, number] | null {
    const hay = fold(haystack);
    const wanted = fold(needle);
    if (wanted.folded === "" || hay.folded === "") return null;
    const found = hay.folded.indexOf(wanted.folded);
    if (found === -1) return null;

    const start = hay.at[found]!;
    let end = hay.at[found + wanted.folded.length - 1]! + 1;
    // The full stop closing the quoted sentence belongs to the sentence. Left
    // out, it survives the replacement as a stray period.
    while (end < haystack.length && /[^\p{Letter}\p{Number}\s]/u.test(haystack[end]!)) end += 1;
    return [start, end];
  }

  /** Where the page's own prose is, in the order worth trying. */
  function container(): HTMLElement {
    return (document.querySelector("main") ??
      document.querySelector("article") ??
      document.body) as HTMLElement;
  }

  /**
   * The block the line is on: the deepest one that holds all of it, first in
   * the document. Deepest, so a wrapping `<div>` full of paragraphs loses to
   * the paragraph; first, so a table of contents further down the page cannot
   * win against the prose.
   */
  function locate(): HTMLElement | "missing" | "split" {
    const root = container();
    const wanted = fold(input.oldLine).folded;
    if (wanted === "") return "missing";

    const matches = Array.from(root.querySelectorAll<HTMLElement>(BLOCKS)).filter((element) =>
      fold(element.textContent ?? "").folded.includes(wanted),
    );
    const deepest = matches.filter(
      (element) => !matches.some((other) => other !== element && element.contains(other)),
    );
    if (deepest.length > 0) return deepest[0]!;

    // On the page, but not inside one block: the sentence runs across a
    // heading and a paragraph, or across two list items. There is no honest
    // single-element edit to make, so nothing is guessed at.
    return fold(root.textContent ?? "").folded.includes(wanted) ? "split" : "missing";
  }

  /** The quoted line as a Range over the element's own text nodes. */
  function rangeFor(element: HTMLElement): Range | null {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes: Array<{ node: Node; start: number }> = [];
    let text = "";
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      nodes.push({ node, start: text.length });
      text += node.nodeValue ?? "";
    }
    if (nodes.length === 0) return null;

    const found = span(text, input.oldLine);
    if (!found) return null;

    const at = (offset: number, isEnd: boolean): { node: Node; offset: number } => {
      for (const entry of nodes) {
        const length = (entry.node.nodeValue ?? "").length;
        const inside = isEnd ? offset <= entry.start + length : offset < entry.start + length;
        if (inside) return { node: entry.node, offset: offset - entry.start };
      }
      const last = nodes[nodes.length - 1]!;
      return { node: last.node, offset: (last.node.nodeValue ?? "").length };
    };

    const start = at(found[0], false);
    const end = at(found[1], true);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  }

  /** The proposed copy as the paragraphs it was written as. */
  function paragraphs(): string[] {
    return input.proposedText
      .split(/\n+/)
      .map((part) => part.trim())
      .filter((part) => part !== "");
  }

  /**
   * One run of the proposed copy, marked so the after shot says which words
   * are the recommendation.
   *
   * Without it the two shots differ by a sentence somewhere in a page of
   * prose, and finding that sentence is work the reader should not have to do
   * – least of all from the thumbnail an issue shows before it is clicked. A
   * highlighter pen over the new copy is the one mark that reads at that size
   * and still reads as the page underneath it.
   *
   * Every declaration is inline and `important`, because a site that styles
   * `mark` for its own purposes would otherwise quietly undo this, and the
   * spread is a box shadow rather than padding so a marked run occupies
   * exactly the space the copy would have without it. That keeps the overflow
   * measurement honest, and so keeps the pair framed the same way.
   */
  function highlight(text: string): HTMLElement {
    const mark = document.createElement("mark");
    mark.setAttribute(HIGHLIGHT, "");
    mark.textContent = text;
    const declarations: Array<[string, string]> = [
      ["background-color", "#f9bd2b"],
      ["color", "#151515"],
      ["box-shadow", "0 0 0 3px #f9bd2b"],
      ["border-radius", "2px"],
      // A run that wraps gets the mark on every line of it rather than one
      // box stretched behind the lot.
      ["-webkit-box-decoration-break", "clone"],
      ["box-decoration-break", "clone"],
      ["text-decoration", "none"],
    ];
    for (const [property, value] of declarations) {
      mark.style.setProperty(property, value, "important");
    }
    return mark;
  }

  /**
   * A run of copy, short of a sentence, is not worth deciding about on its
   * own: "Yes." folds to three letters, which turn up inside plenty of
   * paragraphs by accident, and a mark that stops for one word and starts
   * again reads as a fault rather than as a recommendation. Anything shorter
   * than this takes the verdict of the run before it.
   */
  const MIN_RUN_CHARS = 12;

  /** The proposed copy as sentences, each keeping the whitespace after it. */
  function pieces(text: string): string[] {
    const found = text.match(/[^.!?]+[.!?]*\s*/g);
    return found && found.length > 0 ? found : [text];
  }

  /**
   * Split one paragraph of the rewrite into what the page already says and
   * what the recommendation adds.
   *
   * A rewrite usually keeps some of the copy it replaces: it quotes the
   * sentence that is still true and follows it with the one the launch makes
   * necessary. Marking the whole string then paints the page's own words
   * yellow and tells the reader they are new, which is the one thing the after
   * shot must not do: the mark is what the reader trusts to say which words are
   * the ask. So each sentence is checked against the paragraph as it reads
   * today, folded the same way the line was found, and only the sentences that
   * are not already there are marked.
   */
  function delta(text: string, existing: string): Array<{ text: string; isNew: boolean }> {
    const already = fold(existing).folded;
    const runs: Array<{ text: string; isNew: boolean }> = [];

    for (const piece of pieces(text)) {
      const core = piece.replace(/\s+$/, "");
      const folded = fold(core).folded;
      const previous = runs[runs.length - 1];
      const isNew =
        folded.length < MIN_RUN_CHARS
          ? (previous?.isNew ?? true)
          : already === "" || !already.includes(folded);

      if (previous && previous.isNew === isNew) previous.text += piece;
      else runs.push({ text: piece, isNew });
    }

    return runs;
  }

  /**
   * One paragraph of the rewrite as nodes: the new sentences inside a
   * {@link highlight}, the retained ones as the plain text they already were.
   * The whitespace between sentences stays outside the mark, so a marked run
   * ends where its last word does.
   *
   * A replace keeps the retained sentences, because the copy it replaced has
   * gone and they are how the page still says that part. An insert drops them:
   * the quoted line is still up there, and a rewrite that opens by restating
   * it would otherwise put the same sentence on the page twice.
   */
  function copyInto(text: string, existing: string): DocumentFragment {
    const fragment = document.createDocumentFragment();
    for (const run of delta(text, existing)) {
      if (!run.isNew) {
        if (input.mode !== "insert") fragment.appendChild(document.createTextNode(run.text));
        continue;
      }
      const core = run.text.replace(/\s+$/, "");
      const trailing = run.text.slice(core.length);
      fragment.appendChild(highlight(core));
      if (trailing !== "") fragment.appendChild(document.createTextNode(trailing));
    }
    return fragment;
  }

  /** Whether a paragraph of the rewrite says anything the page does not already. */
  function addsAnything(text: string, existing: string): boolean {
    return delta(text, existing).some((run) => run.isNew);
  }

  /**
   * Put the copy in, with the new words highlighted. A replace swaps the
   * quoted run and leaves the links and code around it alone; an insert leaves
   * the line where it is and puts the new copy next to it. Extra paragraphs
   * are shallow clones of the element they follow, so they inherit the page's
   * own styling for a paragraph.
   *
   * What the copy is compared against is the paragraph as it reads today,
   * taken before anything is changed: a rewrite that keeps a sentence of it
   * keeps the page's words, and the page's words are never the recommendation.
   *
   * Returns why it could not go in, or null when it did.
   */
  function applyEdit(element: HTMLElement): string | null {
    const copy = paragraphs();
    if (copy.length === 0) return "the copy would not go in";
    const existing = element.textContent ?? input.oldLine;

    store.__happeningsOriginal = element.innerHTML;
    let anchor: Element = element;
    let rest = copy;

    if (input.mode === "insert") {
      // An insert keeps the quoted line, so a paragraph of the rewrite that
      // only restates it would put the same sentence on the page twice.
      rest = copy.filter((part) => addsAnything(part, existing));
      if (rest.length === 0) return "every paragraph of the copy is already on the page";
    } else {
      const range = rangeFor(element);
      if (!range) return "the copy would not go in";
      range.deleteContents();
      range.insertNode(copyInto(copy[0]!, existing));
      rest = copy.slice(1);
    }

    for (const extra of rest) {
      const sibling = element.cloneNode(false) as HTMLElement;
      sibling.appendChild(copyInto(extra, existing));
      sibling.setAttribute(INSERTED, "");
      anchor.after(sibling);
      anchor = sibling;
    }
    return null;
  }

  /**
   * Anything floating over the paragraph, hidden. A sticky header or a chat
   * bubble sitting on the words is in both shots and in the way of both. The
   * sidebar and the header that are not over it stay, because they are what
   * makes this a picture of posthog.com.
   */
  function hideOverlays(element: HTMLElement): void {
    const target = element.getBoundingClientRect();
    for (const node of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
      const { position } = window.getComputedStyle(node);
      if (position !== "fixed" && position !== "sticky") continue;
      if (node.contains(element)) continue;
      const rect = node.getBoundingClientRect();
      const overlaps =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.left < target.right &&
        rect.right > target.left &&
        rect.top < target.bottom &&
        rect.bottom > target.top;
      if (overlaps) node.style.visibility = "hidden";
    }
  }

  /**
   * The thing that actually scrolls the paragraph: the nearest ancestor with
   * its own overflow, or the window when there is none.
   *
   * posthog.com puts the whole site inside a scrolling `div`, so the document
   * is exactly one window tall and `window.scrollTo` moves nothing. A page
   * edit a screen or ten below the fold then gets photographed twice at the
   * top of the page, and the pair comes back as two identical PNGs with no
   * mark anywhere in them – the edit was staged, off screen, where neither
   * shot could see it. Whatever scrolls is what gets scrolled.
   */
  function scrollerFor(element: HTMLElement): HTMLElement | null {
    for (let node = element.parentElement; node !== null; node = node.parentElement) {
      if (node === document.body || node === document.documentElement) continue;
      const overflow = window.getComputedStyle(node).overflowY;
      const scrolls = overflow === "auto" || overflow === "scroll" || overflow === "overlay";
      if (scrolls && node.scrollHeight > node.clientHeight + 1) return node;
    }
    return null;
  }

  /** Where the page is parked, in whichever of the two things scrolls. */
  function position(): { scrollY: number; scrollTop: number } {
    const scroller = document.querySelector<HTMLElement>(`[${SCROLLER}]`);
    return { scrollY: window.scrollY, scrollTop: scroller ? scroller.scrollTop : 0 };
  }

  /** Park the paragraph a quarter of the way down the window. */
  function place(element: HTMLElement): { scrollY: number; scrollTop: number } {
    const scroller = scrollerFor(element);

    if (scroller === null) {
      const top = element.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(0, Math.round(top - window.innerHeight * SCROLL_FRACTION)));
      return position();
    }

    scroller.setAttribute(SCROLLER, "");
    const view = scroller.getBoundingClientRect();
    const visible = Math.min(scroller.clientHeight, window.innerHeight);
    const offset = element.getBoundingClientRect().top - view.top;
    scroller.scrollTop = Math.max(
      0,
      Math.round(scroller.scrollTop + offset - visible * SCROLL_FRACTION),
    );

    // A scroller inside another scroller, or one the window has yet to reach:
    // the browser knows how to walk every ancestor, and the fraction above is
    // a nicety next to having the paragraph in the picture at all.
    const rect = element.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) {
      element.scrollIntoView({ block: "center", inline: "nearest" });
    }
    return position();
  }

  /** Put the page back where the before shot was taken from. */
  function restoreScroll(): void {
    const scroller = document.querySelector<HTMLElement>(`[${SCROLLER}]`);
    if (scroller && input.scrollTop !== undefined) scroller.scrollTop = input.scrollTop;
    if (input.scrollY !== undefined) window.scrollTo(0, input.scrollY);
  }

  /**
   * How far the edited copy runs past the bottom of what the shot will show:
   * the window, or the scrolling element's own box when that ends higher,
   * because copy below it is clipped rather than photographed.
   */
  function overflowBy(element: HTMLElement): number {
    let bottom = element.getBoundingClientRect().bottom;
    for (const sibling of Array.from(document.querySelectorAll<HTMLElement>(`[${INSERTED}]`))) {
      bottom = Math.max(bottom, sibling.getBoundingClientRect().bottom);
    }
    const scroller = document.querySelector<HTMLElement>(`[${SCROLLER}]`);
    const floor = scroller
      ? Math.min(window.innerHeight, scroller.getBoundingClientRect().bottom)
      : window.innerHeight;
    return Math.max(0, Math.round(bottom - floor));
  }

  const marked = document.querySelector<HTMLElement>(`[${MARKER}]`);

  if (input.action === "restore") {
    if (!marked || store.__happeningsOriginal === undefined) {
      return { status: "failed", reason: "nothing was staged to restore" };
    }
    marked.innerHTML = store.__happeningsOriginal;
    for (const sibling of Array.from(document.querySelectorAll(`[${INSERTED}]`))) sibling.remove();
    delete store.__happeningsOriginal;
    marked.removeAttribute(MARKER);
    const where = position();
    for (const scroller of Array.from(document.querySelectorAll(`[${SCROLLER}]`))) {
      scroller.removeAttribute(SCROLLER);
    }
    return { status: "ok", ...where, overflowBy: 0 };
  }

  if (input.action === "apply") {
    if (!marked) return { status: "failed", reason: "the line was never located" };
    const problem = applyEdit(marked);
    if (problem !== null) return { status: "failed", reason: problem };
    restoreScroll();
    return { status: "ok", ...position(), overflowBy: overflowBy(marked) };
  }

  const found = locate();
  if (found === "missing" || found === "split") return { status: found };
  found.setAttribute(MARKER, "");
  const where = place(found);
  hideOverlays(found);
  return { status: "ok", ...where, overflowBy: 0 };
}

/**
 * Everything the page needs to ask for, and nothing that only watches it. The
 * site's own requests, plus anybody's fonts, images and stylesheets; a third
 * party's script, which is what an analytics tag, a chat bubble and a cookie
 * banner all are, gets nothing.
 */
export function allowed(pageHost: string, requestHost: string, resourceType: string): boolean {
  if (PASSIVE_RESOURCES.has(resourceType)) return true;
  const site = pageHost.split(".").slice(-2).join(".");
  return requestHost === pageHost || requestHost === site || requestHost.endsWith(`.${site}`);
}

/**
 * One call to {@link stagePageEdit}, as a source string the page evaluates.
 *
 * Handing Playwright the function itself is the obvious way and it breaks in
 * production only. Playwright ships a function by calling `toString()` on it,
 * and the app runs through `tsx`, whose bundler rewrites every nested function
 * declaration as `__name(fn, "fn")` to keep names in stack traces. That helper
 * lives in the module and not in the page, so the browser throws `__name is
 * not defined` – on a morning run, never under the test runner, whose
 * transform does not add it. A no-op `__name` in the closure the call is made
 * from costs a line and makes both run the same way.
 *
 * The argument is baked into the source because a string expression is
 * evaluated and not called: Playwright passes arguments to a function it was
 * given as a function, and to nothing else.
 *
 * Exported so a test drives the same path a morning run does.
 */
export function stageExpression(input: StageInput): string {
  return `(() => { const __name = (fn) => fn; return (${stagePageEdit.toString()})(${JSON.stringify(input)}); })()`;
}

async function stage(page: Page, input: StageInput): Promise<StageOutcome> {
  return page.evaluate<StageOutcome>(stageExpression(input));
}

/**
 * Wait until the document stops changing, or until waiting stops being worth
 * it.
 *
 * A source string rather than a function for the reason {@link stageExpression}
 * is: what Playwright ships into the page is source, and the nested function a
 * `MutationObserver` needs would arrive wrapped in a `__name` the page has
 * never heard of.
 */
function settleExpression(quietMs: number, limitMs: number): string {
  return `new Promise((resolve) => {
    let timer = setTimeout(done, ${quietMs});
    const capped = setTimeout(done, ${limitMs});
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(done, ${quietMs});
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    function done() {
      clearTimeout(timer);
      clearTimeout(capped);
      observer.disconnect();
      resolve(undefined);
    }
  })`;
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("load").catch(() => undefined);
  await page.evaluate(settleExpression(QUIET_MS, SETTLE_TIMEOUT_MS)).catch(() => undefined);
}

/** The three things the browser side needs off a plan. */
function edit(plan: PageEditPlan): Pick<StageInput, "oldLine" | "proposedText" | "mode"> {
  return { oldLine: plan.oldLine, proposedText: plan.proposedText, mode: plan.mode };
}

/**
 * Photograph one page edit: the page as it reads today, then the same page
 * with the proposed copy in the browser's copy of the document.
 *
 * The shots are of the **window**, not of the document, so what comes back is
 * the page as a visitor has it on screen – navigation, sidebar, the real type
 * – rather than a strip of prose. Both are taken at the same scroll offset, so
 * flipping between them in an issue moves only the words that changed.
 */
/**
 * A live posthog.com page, open in a fresh context and ready to photograph, or
 * why it could not be.
 *
 * Shared by the page before/after and by the draft laid out on a real post,
 * because what makes a shot look like posthog.com is all in here: the light
 * theme a signed-out visitor sees, a window a desktop reader has, the site's
 * own fonts and images allowed in and every third party kept out, and the DOM
 * left alone until it has stopped changing. The caller owns the context and
 * closes it whichever way things end.
 */
export type OpenedPage =
  | { status: "open"; context: BrowserContext; page: Page }
  | { status: "skipped"; reason: string };

export async function openLivePage(
  browser: Browser,
  url: string,
  options: CaptureOptions,
): Promise<OpenedPage> {
  const context = await browser.newContext({
    viewport: { ...VIEWPORT },
    deviceScaleFactor: 2,
    // A signed-out visitor on a default machine sees the light theme, and so
    // does whoever opens the issue. A dark shot of a light page is a picture
    // of somebody else's browser.
    colorScheme: "light",
    reducedMotion: "reduce",
    userAgent: options.userAgent,
  });

  const skipped = async (reason: string): Promise<OpenedPage> => {
    await context.close().catch(() => undefined);
    return { status: "skipped", reason };
  };

  try {
    await context.addInitScript(() => {
      try {
        window.localStorage.setItem("theme", "light");
      } catch {
        // A page that forbids storage keeps whatever theme it defaults to.
      }
    });

    const pageHost = new URL(url).hostname;
    await context.route("**/*", async (route) => {
      let host: string;
      try {
        host = new URL(route.request().url()).hostname;
      } catch {
        await route.abort();
        return;
      }
      // Analytics, chat widgets and ad pixels change what the page looks like
      // between two runs and none of them are the page.
      if (allowed(pageHost, host, route.request().resourceType())) await route.continue();
      else await route.abort();
    });

    const page = await context.newPage();
    const response = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS,
    });

    if (!response) return skipped("the page never answered");
    if (!response.ok()) return skipped(`the page answered ${response.status()}`);
    if (new URL(page.url()).hostname !== pageHost) return skipped(`it redirected to ${page.url()}`);
    if (CHALLENGE_TITLE.test(await page.title())) {
      return skipped("a bot check was served instead of the page");
    }

    // A shot taken while the webfont is still loading is a shot of the
    // fallback face, an animation caught mid-way is a shot that differs every
    // run, and a mark written on the page before it hydrates is a mark thrown
    // away with the markup it was written on.
    await settle(page);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.addStyleTag({
      content:
        "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; } html { scroll-behavior: auto !important; }",
    });

    return { status: "open", context, page };
  } catch (error) {
    return skipped(error instanceof Error ? error.message : String(error));
  }
}

export async function captureEdit(
  browser: Browser,
  plan: PageEditPlan,
  options: CaptureOptions,
): Promise<CaptureResult> {
  const opened = await openLivePage(browser, plan.url, options);
  if (opened.status === "skipped") return opened;
  const { context, page } = opened;

  try {
    let height: number = VIEWPORT.height;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const located = await stage(page, { action: "locate", ...edit(plan) });
      if (located.status === "missing") return { status: "missing" };
      if (located.status === "split") {
        return {
          status: "skipped",
          reason: "the quoted line runs across two blocks, so there is no one paragraph to edit",
        };
      }
      if (located.status === "failed") return { status: "skipped", reason: located.reason };

      const before = await page.screenshot({ type: "png" });
      const applied = await stage(page, {
        action: "apply",
        ...edit(plan),
        scrollY: located.scrollY,
        scrollTop: located.scrollTop,
      });
      if (applied.status !== "ok") {
        return {
          status: "skipped",
          reason: applied.status === "failed" ? applied.reason : applied.status,
        };
      }

      // The new copy runs off the bottom of the window, so the after shot
      // would cut it off. Grow the window once and take the pair again, both
      // at the new size: a before and an after of two different windows is
      // worse than no picture at all.
      const grown = Math.min(MAX_VIEWPORT_HEIGHT, height + applied.overflowBy + 48);
      if (applied.overflowBy > 0 && attempt === 0 && grown > height) {
        const restored = await stage(page, { action: "restore", ...edit(plan) });
        if (restored.status !== "ok") {
          return { status: "skipped", reason: "the page could not be put back for a second try" };
        }
        height = grown;
        await page.setViewportSize({ width: VIEWPORT.width, height });
        continue;
      }

      return { status: "captured", before, after: await page.screenshot({ type: "png" }) };
    }

    return { status: "skipped", reason: "the page would not hold still" };
  } catch (error) {
    return { status: "skipped", reason: error instanceof Error ? error.message : String(error) };
  } finally {
    await context.close().catch(() => undefined);
  }
}
