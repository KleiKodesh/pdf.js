/* Copyright 2012 Mozilla Foundation
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/** @typedef {import("../src/display/api").PDFDocumentProxy} PDFDocumentProxy */
/** @typedef {import("./event_utils").EventBus} EventBus */
/** @typedef {import("./pdf_link_service.js").PDFLinkService} PDFLinkService */

import { getNormalizeWithNFKC, isEntireWord } from "./pdf_find_utils.js";
import { binarySearchFirstItem } from "./ui_utils.js";
import { createPromiseCapability } from "pdfjs-lib";
import { internalOpt } from "./internal_evt.js";

const FindState = {
  FOUND: 0,
  NOT_FOUND: 1,
  WRAPPED: 2,
  PENDING: 3,
};

const CHARACTERS_TO_NORMALIZE = new Map([
  ["\u2010", "-"], // Hyphen
  ["\u2018", "'"], // Left single quotation mark
  ["\u2019", "'"], // Right single quotation mark
  ["\u201A", "'"], // Single low-9 quotation mark
  ["\u201B", "'"], // Single high-reversed-9 quotation mark
  ["\u201C", '"'], // Left double quotation mark
  ["\u201D", '"'], // Right double quotation mark
  ["\u201E", '"'], // Double low-9 quotation mark
  ["\u201F", '"'], // Double high-reversed-9 quotation mark
  ["\u00BC", "1/4"], // Vulgar fraction one quarter
  ["\u00BD", "1/2"], // Vulgar fraction one half
  ["\u00BE", "3/4"], // Vulgar fraction three quarters
]);

// These diacritics aren't considered as combining diacritics
// when searching in a document:
//   https://searchfox.org/mozilla-central/source/intl/unicharutil/util/is_combining_diacritic.py.
// The combining class definitions can be found:
//   https://www.unicode.org/reports/tr44/#Canonical_Combining_Class_Values
// Category 0 corresponds to [^\p{Mn}].
const DIACRITICS_EXCEPTION = new Set([
  // UNICODE_COMBINING_CLASS_KANA_VOICING
  // https://www.compart.com/fr/unicode/combining/8
  0x3099, 0x309a,
  // UNICODE_COMBINING_CLASS_VIRAMA (under 0xFFFF)
  // https://www.compart.com/fr/unicode/combining/9
  0x094d, 0x09cd, 0x0a4d, 0x0acd, 0x0b4d, 0x0bcd, 0x0c4d, 0x0ccd, 0x0d3b,
  0x0d3c, 0x0d4d, 0x0dca, 0x0e3a, 0x0eba, 0x0f84, 0x1039, 0x103a, 0x1714,
  0x1734, 0x17d2, 0x1a60, 0x1b44, 0x1baa, 0x1bab, 0x1bf2, 0x1bf3, 0x2d7f,
  0xa806, 0xa82c, 0xa8c4, 0xa953, 0xa9c0, 0xaaf6, 0xabed,
  // 91
  // https://www.compart.com/fr/unicode/combining/91
  0x0c56,
  // 129
  // https://www.compart.com/fr/unicode/combining/129
  0x0f71,
  // 130
  // https://www.compart.com/fr/unicode/combining/130
  0x0f72, 0x0f7a, 0x0f7b, 0x0f7c, 0x0f7d, 0x0f80,
  // 132
  // https://www.compart.com/fr/unicode/combining/132
  0x0f74,
]);
let DIACRITICS_EXCEPTION_STR; // Lazily initialized, see below.

const DIACRITICS_REG_EXP = /\p{M}+/gu;
const SPECIAL_CHARS_REG_EXP = /([+^$|])|(\p{P}+)|(\s+)|(\p{M})|(\p{L})/gu;

// The range [AC00-D7AF] corresponds to the Hangul syllables.
// The few other chars are some CJK Compatibility Ideographs.
const SYLLABLES_REG_EXP = /[\uAC00-\uD7AF\uFA6C\uFACF-\uFAD1\uFAD5-\uFAD7]+/g;
const SYLLABLES_LENGTHS = new Map();
// When decomposed (in using NFD) the above syllables will start
// with one of the chars in this regexp.
const FIRST_CHAR_SYLLABLES_REG_EXP =
  "[\\u1100-\\u1112\\ud7a4-\\ud7af\\ud84a\\ud84c\\ud850\\ud854\\ud857\\ud85f]";

const NFKC_CHARS_TO_NORMALIZE = new Map();

let noSyllablesRegExp = null;
let withSyllablesRegExp = null;

function normalize(text, options = {}) {
  // The diacritics in the text or in the query can be composed or not.
  // So we use a decomposed text using NFD (and the same for the query)
  // in order to be sure that diacritics are in the same order.

  // Collect syllables length and positions.
  const syllablePositions = [];
  let m;
  while ((m = SYLLABLES_REG_EXP.exec(text)) !== null) {
    let { index } = m;
    for (const char of m[0]) {
      let len = SYLLABLES_LENGTHS.get(char);
      if (!len) {
        len = char.normalize("NFD").length;
        SYLLABLES_LENGTHS.set(char, len);
      }
      syllablePositions.push([len, index++]);
    }
  }

  const hasSyllables = syllablePositions.length > 0;
  const ignoreDashEOL = options.ignoreDashEOL ?? false;

  let normalizationRegex;
  if (!hasSyllables && noSyllablesRegExp) {
    normalizationRegex = noSyllablesRegExp;
  } else if (hasSyllables && withSyllablesRegExp) {
    normalizationRegex = withSyllablesRegExp;
  } else {
    // Compile the regular expression for text normalization once.
    const replace = CHARACTERS_TO_NORMALIZE.keys().join("");
    const toNormalizeWithNFKC = getNormalizeWithNFKC();

    // 3040-309F: Hiragana
    // 30A0-30FF: Katakana
    const CJK = "(?:\\p{Ideographic}|[\u3040-\u30FF])";
    const HKDiacritics = "(?:\u3099|\u309A)";
    const BrokenWord = `\\p{Ll}-\\n(?=\\p{Ll})|\\p{Lu}-\\n(?=\\p{L})`;

    const regexps = [
      /* p1 */ `[${replace}]`,
      /* p2 */ `[${toNormalizeWithNFKC}]`,
      /* p3 */ `${HKDiacritics}\\n`,
      /* p4 */ "\\p{M}+(?:-\\n)?",
      /* p5 */ `${BrokenWord}`,
      /* p6 */ "\\S-\\n",
      /* p7 */ `${CJK}\\n`,
      /* p8 */ "\\n",
      /* p9 */ hasSyllables
        ? FIRST_CHAR_SYLLABLES_REG_EXP
        : // Most of the syllables belong to Hangul so there are no need
          // to search for them in a non-Hangul document.
          // We use the \0 in order to have the same number of groups.
          "\\u0000",
    ];
    normalizationRegex = new RegExp(
      regexps.map(r => `(${r})`).join("|"),
      "gmu"
    );

    if (hasSyllables) {
      withSyllablesRegExp = normalizationRegex;
    } else {
      noSyllablesRegExp = normalizationRegex;
    }
  }

  // The goal of this function is to normalize the string and
  // be able to get from an index in the new string the
  // corresponding index in the old string.
  // For example if we have: abCd12ef456gh where C is replaced by ccc
  // and numbers replaced by nothing (it's the case for diacritics), then
  // we'll obtain the normalized string: abcccdefgh.
  // So here the reverse map is: [0,1,2,2,2,3,6,7,11,12].

  // The goal is to obtain the array: [[0, 0], [3, -1], [4, -2],
  // [6, 0], [8, 3]].
  // which can be used like this:
  //  - let say that i is the index in new string and j the index
  //    the old string.
  //  - if i is in [0; 3[ then j = i + 0
  //  - if i is in [3; 4[ then j = i - 1
  //  - if i is in [4; 6[ then j = i - 2
  //  ...
  // Thanks to a binary search it's easy to know where is i and what's the
  // shift.
  // Let say that the last entry in the array is [x, s] and we have a
  // substitution at index y (old string) which will replace o chars by n chars.
  // Firstly, if o === n, then no need to add a new entry: the shift is
  // the same.
  // Secondly, if o < n, then we push the n - o elements:
  // [y - (s - 1), s - 1], [y - (s - 2), s - 2], ...
  // Thirdly, if o > n, then we push the element: [y - (s - n), o + s - n]

  // Collect diacritics length and positions.
  const rawDiacriticsPositions = [];
  while ((m = DIACRITICS_REG_EXP.exec(text)) !== null) {
    rawDiacriticsPositions.push([m[0].length, m.index]);
  }

  let normalized = text.normalize("NFD");
  const positions = [0, 0];
  let rawDiacriticsIndex = 0;
  let syllableIndex = 0;
  let shift = 0;
  let shiftOrigin = 0;
  let eol = 0;
  let hasDiacritics = false;

  normalized = normalized.replace(
    normalizationRegex,
    (match, p1, p2, p3, p4, p5, p6, p7, p8, p9, i) => {
      i -= shiftOrigin;
      if (p1) {
        // Maybe fractions or quotations mark...
        const replacement = CHARACTERS_TO_NORMALIZE.get(p1);
        const jj = replacement.length;
        for (let j = 1; j < jj; j++) {
          positions.push(i - shift + j, shift - j);
        }
        shift -= jj - 1;
        return replacement;
      }

      if (p2) {
        // Use the NFKC representation to normalize the char.
        const replacement = NFKC_CHARS_TO_NORMALIZE.getOrInsertComputed(
          p2,
          () => p2.normalize("NFKC")
        );
        const jj = replacement.length;
        for (let j = 1; j < jj; j++) {
          positions.push(i - shift + j, shift - j);
        }
        shift -= jj - 1;
        return replacement;
      }

      if (p3) {
        // We've a Katakana-Hiragana diacritic followed by a \n so don't replace
        // the \n by a whitespace.
        hasDiacritics = true;

        // Diacritic.
        if (i + eol === rawDiacriticsPositions[rawDiacriticsIndex]?.[1]) {
          ++rawDiacriticsIndex;
        } else {
          // i is the position of the first diacritic
          // so (i - 1) is the position for the letter before.
          positions.push(i - 1 - shift + 1, shift - 1);
          shift -= 1;
          shiftOrigin += 1;
        }

        // End-of-line.
        positions.push(i - shift + 1, shift);
        shiftOrigin += 1;
        eol += 1;

        return p3.charAt(0);
      }

      if (p4) {
        const hasTrailingDashEOL = p4.endsWith("\n");
        const len = hasTrailingDashEOL ? p4.length - 2 : p4.length;

        // Diacritics.
        hasDiacritics = true;
        let jj = len;
        if (i + eol === rawDiacriticsPositions[rawDiacriticsIndex]?.[1]) {
          jj -= rawDiacriticsPositions[rawDiacriticsIndex][0];
          ++rawDiacriticsIndex;
        }

        for (let j = 1; j <= jj; j++) {
          // i is the position of the first diacritic
          // so (i - 1) is the position for the letter before.
          positions.push(i - 1 - shift + j, shift - j);
        }
        shift -= jj;
        shiftOrigin += jj;

        if (hasTrailingDashEOL) {
          // Diacritics are followed by a -\n.
          // See comments in `if (p6)` block.
          i += len - 1;
          positions.push(i - shift + 1, 1 + shift);
          shift += 1;
          shiftOrigin += 1;
          eol += 1;
          return p4.slice(0, len);
        }

        return p4;
      }

      if (p5) {
        if (ignoreDashEOL) {
          // Keep the - but remove the EOL.
          shiftOrigin += 1;
          eol += 1;
          return p5.slice(0, -1);
        }
        // In "X-\ny", "-\n" is removed because an hyphen at the end of a line
        // between two letters is likely here to mark a break in a word.
        // If X is encoded with UTF-32 then it can have a length greater than 1.
        // The \n isn't in the original text so here y = i, n = X.len - 2 and
        // o = X.len - 1.
        const len = p5.length - 2;
        positions.push(i - shift + len, 1 + shift);
        shift += 1;
        shiftOrigin += 1;
        eol += 1;
        return p5.slice(0, -2);
      }

      if (p6) {
        // A - following a non-space character that is not detected as the
        // hyphen breaking a word in two lines needs to be preserved. It could
        // be, for example, in a compound word or in a date.
        // Only remove the newline.
        shiftOrigin += 1;
        eol += 1;
        return p6.slice(0, -1);
      }

      if (p7) {
        // An ideographic at the end of a line doesn't imply adding an extra
        // white space.
        // A CJK can be encoded in UTF-32, hence their length isn't always 1.
        const len = p7.length - 1;
        positions.push(i - shift + len, shift);
        shiftOrigin += 1;
        eol += 1;
        return p7.slice(0, -1);
      }

      if (p8) {
        // eol is replaced by space: "foo\nbar" is likely equivalent to
        // "foo bar".
        positions.push(i - shift + 1, shift - 1);
        shift -= 1;
        shiftOrigin += 1;
        eol += 1;
        return " ";
      }

      // p9
      if (i + eol === syllablePositions[syllableIndex]?.[1]) {
        // A syllable (1 char) is replaced with several chars (n) so
        // newCharsLen = n - 1.
        const newCharLen = syllablePositions[syllableIndex][0] - 1;
        ++syllableIndex;
        for (let j = 1; j <= newCharLen; j++) {
          positions.push(i - (shift - j), shift - j);
        }
        shift -= newCharLen;
        shiftOrigin += newCharLen;
      }
      return p9;
    }
  );

  positions.push(normalized.length, shift);
  const starts = new Uint32Array(positions.length >> 1);
  const shifts = new Int32Array(positions.length >> 1);
  for (let i = 0, ii = positions.length; i < ii; i += 2) {
    starts[i >> 1] = positions[i];
    shifts[i >> 1] = positions[i + 1];
  }

  return [normalized, [starts, shifts], hasDiacritics];
}

// Determine the original, non-normalized, match index such that highlighting of
// search results is correct in the `textLayer` for strings containing e.g. "½"
// characters; essentially "inverting" the result of the `normalize` function.
function getOriginalIndex(diffs, pos, len) {
  if (!diffs) {
    return [pos, len];
  }

  const [starts, shifts] = diffs;
  // First char in the new string.
  const start = pos;
  // Last char in the new string.
  const end = pos + len - 1;
  let i = binarySearchFirstItem(starts, x => x >= start);
  if (starts[i] > start) {
    --i;
  }

  let j = binarySearchFirstItem(starts, x => x >= end, i);
  if (starts[j] > end) {
    --j;
  }

  // First char in the old string.
  const oldStart = start + shifts[i];

  // Last char in the old string.
  const oldEnd = end + shifts[j];
  const oldLen = oldEnd + 1 - oldStart;

  return [oldStart, oldLen];
}

/**
 * @typedef {object} PDFFindControllerOptions
 * @property {PDFLinkService} linkService - The navigation/linking service.
 * @property {EventBus} eventBus - The application event bus.
 * @property {number} [delay] - The number of milliseconds to delay execution of
 *   find commands. In the viewer each keystroke in the find bar triggers a
 *   `find` event, so this delay avoids triggering a search prematurely when the
 *   user is still typing the query. The default value is 250.
 * @property {boolean} [updateMatchesCountOnProgress] - True if the matches
 *   count must be updated on progress or only when the last page is reached.
 *   The default value is `true`.
 */

/**
 * Provides search functionality to find a given string in a PDF document.
 */
// How many items back a copy of the same text drawn at the same place is
// looked for, and how close (as a fraction of the font size) it must be.
const DRAWN_COPY_LOOKBACK = 16;
// Pages whose text is read at once under random access (#queueExtractText).
const RANDOM_ACCESS_TEXT_LANES = 6;
// How many pages' text content is kept for getPageTextContent.
const TEXT_CONTENTS_KEPT = 64;
const DRAWN_COPY_TOLERANCE = 0.15;

/**
 * Some PDFs draw the same text several times a fraction of a point apart (a
 * "fake bold"): each copy is its own text item, so a search would find the
 * word once per copy. Returns, per item, whether it repeats the text of one
 * of the items just before it, in the same font size, at the same place
 * (within DRAWN_COPY_TOLERANCE of the font size).
 *
 * The copies are NOT removed from the page string: the text layer still
 * renders every item, and the match offsets must index its
 * textContentItemsStr (see TextHighlighter._convertMatches). Instead a copy's
 * text is replaced by as many "\0" characters, which keeps every offset and
 * item length while nothing can match there.
 */
function findDrawnCopies(items) {
  const copies = new Array(items.length).fill(false);
  for (let i = 0, ii = items.length; i < ii; i++) {
    const { str, transform } = items[i];
    if (!str?.trim() || !transform) {
      continue;
    }
    const size = Math.hypot(transform[0], transform[1]);
    const tolerance = Math.max(0.5, size * DRAWN_COPY_TOLERANCE);
    for (let j = i - 1; j >= 0 && j >= i - DRAWN_COPY_LOOKBACK; j--) {
      const other = items[j];
      if (
        other.str === str &&
        other.transform &&
        Math.abs(Math.hypot(other.transform[0], other.transform[1]) - size) <=
          tolerance &&
        Math.abs(other.transform[4] - transform[4]) <= tolerance &&
        Math.abs(other.transform[5] - transform[5]) <= tolerance
      ) {
        copies[i] = true;
        break;
      }
    }
  }
  return copies;
}

class PDFFindController {
  #state = null;

  #updateMatchesCountOnProgress = true;

  #delay = 0;

  #visitedPagesCount = 0;

  #copiedPageData = null;

  #savedPageData = null;

  // Text extractions are tied to the page order they were started in; it
  // changes on every pages edit, which makes the pending ones stale.
  #textGeneration = 0;

  // Per page index: true once its text was extracted (or failed for good).
  #textExtracted = [];

  // Text extraction lanes: one (in page order) when the whole file is at
  // hand; under random access (no auto-fetch) several pages are read at once,
  // so a page waiting for its bytes doesn't hold up the next ones.
  #textLanes = [];

  #nextLane = 0;

  // Exact per-page counts from the text index for the current search (all
  // pages indexed), so the total shows before the pages are read.
  #indexCounts = null;

  /**
   * @param {PDFFindControllerOptions} options
   */
  constructor({
    linkService,
    eventBus,
    delay = 250,
    updateMatchesCountOnProgress = true,
  }) {
    this._linkService = linkService;
    this._eventBus = eventBus;
    this.#updateMatchesCountOnProgress = updateMatchesCountOnProgress;
    this.#delay = delay;

    /**
     * Callback used to check if a `pageNumber` is currently visible.
     * @type {Function}
     */
    this.onIsPageVisible = null;

    /**
     * Optional full-text index of the document (see pdf_text_index.js): pages
     * it rules out are not extracted nor searched, and text is extracted
     * lazily, only for the pages a search needs.
     * @type {import("./pdf_text_index.js").PdfTextIndex|
     *   import("./pdf_term_index.js").PdfTermIndex|null}
     */
    this.textIndex = null;
    this.#indexCounts = null;

    this.#reset();
    eventBus.on("find", this.#onFind.bind(this), internalOpt);
    eventBus.on("findbarclose", this.#onFindBarClose.bind(this), internalOpt);
    eventBus.on("pagesedited", this.#onPagesEdited.bind(this), internalOpt);
    eventBus.on(
      "textlayerrendered",
      this.#onTextLayerRendered.bind(this),
      internalOpt
    );
  }

  get highlightMatches() {
    return this._highlightMatches;
  }

  get pageMatches() {
    return this._pageMatches;
  }

  get pageMatchesLength() {
    return this._pageMatchesLength;
  }

  get selected() {
    return this._selected;
  }

  get state() {
    return this.#state;
  }

  /**
   * Set a reference to the PDF document in order to search it.
   * Note that searching is not possible if this method is not called.
   * @param {PDFDocumentProxy} pdfDocument - The PDF document to search.
   */
  setDocument(pdfDocument) {
    if (this._pdfDocument) {
      this.#reset();
    }
    if (!pdfDocument) {
      return;
    }
    this._pdfDocument = pdfDocument;
    this._firstPageCapability.resolve();
  }

  #onFind(state) {
    if (!state) {
      return;
    }
    const pdfDocument = this._pdfDocument;
    const { type } = state;

    if (this.#state === null || this.#shouldDirtyMatch(state)) {
      this._dirtyMatch = true;
    }
    this.#state = state;
    if (type !== "highlightallchange") {
      this.#updateUIState(FindState.PENDING);
    }

    this._firstPageCapability.promise.then(() => {
      // If the document was closed before searching began, or if the search
      // operation was relevant for a previously opened document, do nothing.
      if (
        !this._pdfDocument ||
        (pdfDocument && this._pdfDocument !== pdfDocument)
      ) {
        return;
      }
      this.#extractText();

      const findbarClosed = !this._highlightMatches;
      const pendingTimeout = !!this._findTimeout;

      if (this._findTimeout) {
        clearTimeout(this._findTimeout);
        this._findTimeout = null;
      }
      if (!type) {
        // Trigger the find action with a small delay to avoid starting the
        // search when the user is still typing (saving resources).
        this._findTimeout = setTimeout(() => {
          this.#nextMatch();
          this._findTimeout = null;
        }, this.#delay);
      } else if (this._dirtyMatch) {
        // Immediately trigger searching for non-'find' operations, when the
        // current state needs to be reset and matches re-calculated.
        this.#nextMatch();
      } else if (type === "again") {
        this.#nextMatch();

        // When the findbar was previously closed, and `highlightAll` is set,
        // ensure that the matches on all active pages are highlighted again.
        if (findbarClosed && this.#state.highlightAll) {
          this.#updateAllPages();
        }
      } else if (type === "highlightallchange") {
        // If there was a pending search operation, synchronously trigger a new
        // search *first* to ensure that the correct matches are highlighted.
        if (pendingTimeout) {
          this.#nextMatch();
        } else {
          this._highlightMatches = true;
        }
        this.#updateAllPages(); // Update the highlighting on all active pages.
      } else {
        this.#nextMatch();
      }
    });
  }

  /**
   * @typedef {object} PDFFindControllerScrollMatchIntoViewParams
   * @property {HTMLElement} element
   * @property {number} pageIndex
   * @property {number} matchIndex
   */

  /**
   * Scroll the current match into view.
   * @param {PDFFindControllerScrollMatchIntoViewParams} params
   */
  scrollMatchIntoView({ element = null, pageIndex = -1, matchIndex = -1 }) {
    if (!this._scrollMatches || !element) {
      return;
    } else if (matchIndex === -1 || matchIndex !== this._selected.matchIdx) {
      return;
    } else if (pageIndex === -1 || pageIndex !== this._selected.pageIdx) {
      return;
    }
    this._scrollMatches = false; // Ensure that scrolling only happens once.
    element.scrollIntoView({ block: "start", inline: "center" });
  }

  #reset() {
    this.#indexCounts = null;
    this._highlightMatches = false;
    this._scrollMatches = false;
    this._pdfDocument = null;
    this._pageMatches = [];
    this._pageMatchesLength = [];
    this.#visitedPagesCount = 0;
    this.#state = null;
    // Currently selected match.
    this._selected = {
      pageIdx: -1,
      matchIdx: -1,
    };
    // Where the find algorithm currently is in the document.
    this._offset = {
      pageIdx: null,
      matchIdx: null,
      wrapped: false,
    };
    this._extractTextPromises = [];
    this._pageContents = []; // Stores the normalized text for each page.
    this.#textContents.clear();
    this._pageDiffs = [];
    this._hasDiacritics = [];
    this.#textGeneration++;
    this.#textExtracted = [];
    this.#textLanes = [];
    this.#nextLane = 0;
    this._matchesCountTotal = 0;
    this._pagesToSearch = null;
    this._pendingFindMatches = new Set();
    this._resumePageIdx = null;
    this._dirtyMatch = false;
    clearTimeout(this._findTimeout);
    this._findTimeout = null;
    this.#copiedPageData = null;

    this._firstPageCapability = createPromiseCapability();
  }

  /**
   * @type {string|Array} The (current) normalized search query.
   */
  get #query() {
    const { query } = this.#state;
    if (typeof query === "string") {
      if (query !== this._rawQuery) {
        this._rawQuery = query;
        [this._normalizedQuery] = normalize(query);
      }
      return this._normalizedQuery;
    }
    // We don't bother caching the normalized search query in the Array-case,
    // since this code-path is *essentially* unused in the default viewer.
    return (query || []).filter(Boolean).map(q => normalize(q)[0]);
  }

  #shouldDirtyMatch(state) {
    // When the search query changes, regardless of the actual search command
    // used, always re-calculate matches to avoid errors (fixes bug 1030622).
    const newQuery = state.query,
      prevQuery = this.#state.query;
    const newType = typeof newQuery,
      prevType = typeof prevQuery;

    if (newType !== prevType) {
      return true;
    }
    if (newType === "string") {
      if (newQuery !== prevQuery) {
        return true;
      }
    } else if (
      /* isArray && */ JSON.stringify(newQuery) !== JSON.stringify(prevQuery)
    ) {
      return true;
    }

    switch (state.type) {
      case "again":
        const pageNumber = this._selected.pageIdx + 1;
        const linkService = this._linkService;
        // Only treat a 'findagain' event as a new search operation when it's
        // *absolutely* certain that the currently selected match is no longer
        // visible, e.g. as a result of the user scrolling in the document.
        //
        // NOTE: If only a simple `this._linkService.page` check was used here,
        // there's a risk that consecutive 'findagain' operations could "skip"
        // over matches at the top/bottom of pages thus making them completely
        // inaccessible when there's multiple pages visible in the viewer.
        return (
          pageNumber >= 1 &&
          pageNumber <= linkService.pagesCount &&
          pageNumber !== linkService.page &&
          !(this.onIsPageVisible?.(pageNumber) ?? true)
        );
      case "highlightallchange":
        return false;
    }
    return true;
  }

  #convertToRegExpString(query, hasDiacritics) {
    const { matchDiacritics } = this.#state;
    let isUnicode = false;
    const addExtraWhitespaces = (original, fixed) => {
      if (original === query) {
        return fixed;
      }
      if (query.startsWith(original)) {
        return `${fixed}[ ]*`;
      }
      return query.endsWith(original) ? `[ ]*${fixed}` : `[ ]*${fixed}[ ]*`;
    };
    query = query.replaceAll(
      SPECIAL_CHARS_REG_EXP,
      (
        match,
        p1 /* to escape */,
        p2 /* punctuation */,
        p3 /* whitespaces */,
        p4 /* diacritics */,
        p5 /* letters */
      ) => {
        // We don't need to use a \s for whitespaces since all the different
        // kind of whitespaces are replaced by a single " ".

        if (p1) {
          // Escape characters like *+?... to not interfere with regexp syntax.
          return addExtraWhitespaces(p1, RegExp.escape(p1));
        }
        if (p2) {
          // Allow whitespaces around group of punctuation signs.
          return addExtraWhitespaces(p2, RegExp.escape(p2));
        }
        if (p3) {
          // Replace spaces by \s+ to be sure to match any spaces.
          return "[ ]+";
        }
        if (matchDiacritics) {
          return p4 || p5;
        }

        if (p4) {
          // Diacritics are removed with few exceptions.
          return DIACRITICS_EXCEPTION.has(p4.charCodeAt(0)) ? p4 : "";
        }

        // A letter has been matched and it can be followed by any diacritics
        // in normalized text.
        if (hasDiacritics) {
          isUnicode = true;
          return `${p5}\\p{M}*`;
        }
        return p5;
      }
    );
    if (!query) {
      return [false, ""];
    }

    const trailingSpaces = "[ ]*";
    if (query.endsWith(trailingSpaces)) {
      // The [ ]* has been added in order to help to match "foo . bar" but
      // it doesn't make sense to match some whitespaces after the dot
      // when it's the last character.
      query = query.slice(0, query.length - trailingSpaces.length);
    }

    // Each "+" contributes one required space.
    query = query.replaceAll(
      /(?:\[ \][*+]){2,}/g,
      spaces => `[ ]{${spaces.split("+").length - 1},}`
    );
    if (query.startsWith("[ ]")) {
      // Avoid quadratic retries; keep the last space for diacritic matches.
      query = `(?:(?<![ ])|(?![ ]{2}))${query}`;
    }

    if (matchDiacritics) {
      // aX must not match aXY.
      if (hasDiacritics) {
        DIACRITICS_EXCEPTION_STR ||= String.fromCharCode(
          ...DIACRITICS_EXCEPTION
        );

        isUnicode = true;
        query = `${query}(?=[${DIACRITICS_EXCEPTION_STR}]|[^\\p{M}]|$)`;
      }
    }

    return [isUnicode, query];
  }

  #calculateMatch(pageIndex, ruledOut = false) {
    if (!this.#state) {
      return;
    }
    const query = this.#query;
    if (query.length === 0) {
      return; // Do nothing: the matches should be wiped out already.
    }
    // A page the text index rules out has no match: its text isn't needed.
    const matcherResult = ruledOut
      ? []
      : this.match(query, this._pageContents[pageIndex], pageIndex);

    const matches = (this._pageMatches[pageIndex] = []);
    const matchesLength = (this._pageMatchesLength[pageIndex] = []);
    if (!matcherResult?.length) {
      this.#textContents.delete(pageIndex); // kept only for pages with hits
    }
    const diffs = this._pageDiffs[pageIndex];

    matcherResult?.forEach(({ index, length }) => {
      const [matchPos, matchLen] = getOriginalIndex(diffs, index, length);
      if (matchLen) {
        matches.push(matchPos);
        matchesLength.push(matchLen);
      }
    });

    // When `highlightAll` is set, ensure that the matches on previously
    // rendered (and still active) pages are correctly highlighted.
    if (this.#state.highlightAll) {
      this.#updatePage(pageIndex);
    }
    if (this._resumePageIdx === pageIndex) {
      this._resumePageIdx = null;
      this.#nextPageMatch();
    }

    // Update the match count.
    const pageMatchesCount = matches.length;
    this._matchesCountTotal += pageMatchesCount;
    if (this.#updateMatchesCountOnProgress) {
      if (pageMatchesCount > 0) {
        this.#updateUIResultsCount();
      }
    } else if (++this.#visitedPagesCount === this._linkService.pagesCount) {
      // For example, in GeckoView we want to have only the final update because
      // the Java side provides only one object to update the counts.
      this.#updateUIResultsCount();
    }
  }

  /**
   * @typedef {object} FindMatch
   * @property {number} index - The start of the matched text in the page's
   *   string contents.
   * @property {number} length - The length of the matched text.
   */

  /**
   * @param {string | string[]} query - The search query.
   * @param {string} pageContent - The text content of the page to search in.
   * @param {number} pageIndex - The index of the page that is being processed.
   * @returns {FindMatch[] | undefined} An array of matches in the provided
   *   page.
   */
  match(query, pageContent, pageIndex) {
    const hasDiacritics = this._hasDiacritics[pageIndex];

    let isUnicode = false;
    if (typeof query === "string") {
      [isUnicode, query] = this.#convertToRegExpString(query, hasDiacritics);
    } else {
      // Words are sorted in reverse order to be sure that "foobar" is matched
      // before "foo" in case the query is "foobar foo".
      query = query
        .sort()
        .reverse()
        .map(q => {
          const [isUnicodePart, queryPart] = this.#convertToRegExpString(
            q,
            hasDiacritics
          );
          isUnicode ||= isUnicodePart;
          return queryPart && `(${queryPart})`;
        })
        .filter(Boolean)
        .join("|");
    }
    if (!query) {
      // The query can be empty because some chars like diacritics could have
      // been stripped out.
      return undefined;
    }

    const { caseSensitive, entireWord } = this.#state;
    const flags = `g${isUnicode ? "u" : ""}${caseSensitive ? "" : "i"}`;
    query = new RegExp(query, flags);

    const matches = [];
    let match;
    while ((match = query.exec(pageContent)) !== null) {
      if (
        entireWord &&
        !isEntireWord(pageContent, match.index, match[0].length)
      ) {
        continue;
      }
      matches.push({ index: match.index, length: match[0].length });
    }
    return matches;
  }

  /** Whether the text index can rule pages out (it has indexed pages). */
  get #indexInUse() {
    return !!this.textIndex?.indexed.some(Boolean);
  }

  #extractText() {
    // Perform text extraction once if this method is called multiple times.
    // An index that has no page yet (it learns from this search) changes
    // nothing: all pages are read as without one.
    if (this.#indexInUse) {
      // Extracted lazily, page by page, see #ensureExtractText.
      return;
    }
    if (this._extractTextPromises.length > 0) {
      // Pages left out while a text index was used are extracted now.
      for (let i = 0, ii = this._linkService.pagesCount; i < ii; i++) {
        this.#ensureExtractText(i);
      }
      return;
    }
    this.#textExtracted = [];
    this.#textLanes = [];
    this.#nextLane = 0;
    for (let i = 0, ii = this._linkService.pagesCount; i < ii; i++) {
      this.#queueExtractText(i);
    }
  }

  #ensureExtractText(i) {
    if (!this._extractTextPromises[i]) {
      this.#queueExtractText(i);
    }
    return this._extractTextPromises[i];
  }

  // The text content of recently extracted pages that have matches, for the
  // viewer's result snippets (getPageTextContent): one extraction for both.
  #textContents = new Map();

  #keepTextContent(pageIndex, textContent) {
    this.#textContents.delete(pageIndex);
    this.#textContents.set(pageIndex, textContent);
    if (this.#textContents.size > TEXT_CONTENTS_KEPT) {
      this.#textContents.delete(this.#textContents.keys().next().value);
    }
  }

  /**
   * The text content (`disableNormalization: true`) this controller extracted
   * for a page with matches, if it still holds it; otherwise null.
   * @param {number} pageIndex - zero-based.
   */
  getPageTextContent(pageIndex) {
    return this.#textContents.get(pageIndex) ?? null;
  }

  #indexQueue = [];

  #indexScheduled = false;

  /** Adds extracted pages to `index` while the thread is idle. */
  #queueIndexPage(index, pageIndex, pageString) {
    this.#indexQueue.push([index, pageIndex, pageString]);
    if (this.#indexScheduled) {
      return;
    }
    this.#indexScheduled = true;
    const later =
      typeof requestIdleCallback === "function"
        ? f => requestIdleCallback(f, { timeout: 2000 })
        : f => setTimeout(() => f(null), 50);
    const work = deadline => {
      while (this.#indexQueue.length) {
        if (deadline && deadline.timeRemaining() < 2) {
          later(work);
          return;
        }
        const [idx, i, str] = this.#indexQueue.shift();
        if (idx !== this.textIndex || idx.indexed[i]) {
          continue;
        }
        try {
          idx.addPages(i, [str]);
          idx.onPagesAdded?.();
        } catch (ex) {
          console.error("Text index: adding a page failed", ex);
        }
      }
      this.#indexScheduled = false;
    };
    later(work);
  }

  /**
   * The pages the text index rules out for the current search (no match
   * there): indexed pages it doesn't list.
   */
  #pagesRuledOut() {
    const index = this.textIndex;
    const { query, caseSensitive, entireWord, matchDiacritics } = this.#state;
    if (!this.#indexInUse || typeof query !== "string") {
      return null;
    }
    try {
      const { pages, exact, missing } = index.search({
        query,
        caseSensitive,
        entireWord,
        matchDiacritics,
      });
      if (exact && missing.length === 0) {
        this.#indexCounts = new Map(pages.map(p => [p.pageIndex, p.count]));
      }
      const hit = new Set(pages.map(p => p.pageIndex));
      const out = new Set();
      for (let i = 0, ii = index.numPages; i < ii; i++) {
        if (index.indexed[i] && !hit.has(i)) {
          out.add(i);
        }
      }
      return out;
    } catch (ex) {
      console.error("Text index search failed", ex);
      return null;
    }
  }

  /**
   * Queue the text extraction of the page at index `i`, behind the others.
   * The result is only stored when the page order didn't change in between:
   * after a pages edit the page at that index may be another one, so a stale
   * extraction writes nothing and the edit queues the page again
   * (see #requeueMissingText).
   */
  #queueExtractText(i) {
    const textOptions = { disableNormalization: true };
    const pdfDoc = this._pdfDocument;
    const generation = this.#textGeneration;
    const { promise, resolve } = createPromiseCapability();
    this._extractTextPromises[i] = promise;

    const isStale = () =>
      pdfDoc !== this._pdfDocument || generation !== this.#textGeneration;

    const laneCount = pdfDoc?.loadingParams?.disableAutoFetch
      ? RANDOM_ACCESS_TEXT_LANES
      : 1;
    const lane = this.#nextLane++ % laneCount;
    // The first page queued is read alone (its result shows first), then the
    // other lanes start.
    const start = this.#textLanes.length
      ? this.#textLanes[0]
      : Promise.resolve();
    this.#textLanes[lane] = (this.#textLanes[lane] || start).then(async () => {
      if (isStale()) {
        resolve();
        return;
      }
      try {
        const pdfPage = await pdfDoc.getPage(i + 1);
        const textContent = await pdfPage.getTextContent(textOptions);
        this.#keepTextContent(i, textContent);

        if (isStale()) {
          resolve();
          return;
        }
        const strBuf = [];
        const { items } = textContent;
        const copies = findDrawnCopies(items);

        for (let k = 0, kk = items.length; k < kk; k++) {
          const textItem = items[k];
          strBuf.push(
            copies[k] ? "\0".repeat(textItem.str.length) : textItem.str
          );
          if (textItem.hasEOL) {
            strBuf.push("\n");
          }
        }
        const pageString = strBuf.join("");
        // Store the normalized page content (text items) as one string.
        [this._pageContents[i], this._pageDiffs[i], this._hasDiacritics[i]] =
          normalize(pageString);
        // The text index learns the page from this same extraction (one
        // getTextContent per page for both), in idle time: never on the
        // search's path.
        if (this.textIndex?.addPages && !this.textIndex.indexed[i]) {
          this.#queueIndexPage(this.textIndex, i, pageString);
        }
      } catch (ex) {
        if (isStale()) {
          resolve();
          return;
        }
        console.error(`Unable to get text content for page ${i + 1}`, ex);
        // Page error -- assuming no text content.
        [this._pageContents[i], this._pageDiffs[i], this._hasDiacritics[i]] = [
          "",
          null,
          false,
        ];
      }
      this.#textExtracted[i] = true;
      resolve();
    });
  }

  /**
   * Drop the extractions queued for the previous page order, and queue every
   * page whose text wasn't extracted yet at its current index.
   */
  #requeueMissingText() {
    this.#textGeneration++;
    this.#textLanes = [];
    this.#nextLane = 0;
    for (let i = 0, ii = this._extractTextPromises.length; i < ii; i++) {
      if (this.#textExtracted[i] !== true) {
        this.#queueExtractText(i);
      }
    }
  }

  // ---- Matches found by another search (KleiKodesh) ----
  // The app's in-document search runs in its own process and says which pages
  // hold matches. This controller then only marks them: a page's text is read
  // when the page is drawn (its text layer) or a match on it is shown, never
  // in advance, and no other page is read.

  /** @type {{ pages: Set<number>, generation: number } | null} */
  #external = null;

  #externalGeneration = 0;

  /**
   * Shows the matches of a search done elsewhere: `query` (a string, or the
   * words to mark) on the pages listed, as the find options say. Replaces any
   * search shown before. More pages may follow (`addMatchPages`).
   * @param {object} params
   * @param {string | string[]} params.query
   * @param {Iterable<number>} params.pages - 0-based pages holding matches.
   * @param {boolean} [params.caseSensitive]
   * @param {boolean} [params.entireWord]
   * @param {boolean} [params.matchDiacritics]
   */
  showMatches({
    query,
    pages,
    caseSensitive = false,
    entireWord = false,
    matchDiacritics = false,
  }) {
    if (this._findTimeout) {
      clearTimeout(this._findTimeout);
      this._findTimeout = null;
    }
    this.#state = {
      type: "external",
      query,
      caseSensitive,
      entireWord,
      matchDiacritics,
      highlightAll: true,
      findPrevious: false,
    };
    this._dirtyMatch = false;
    this._resumePageIdx = null;
    this._highlightMatches = true;
    this._scrollMatches = false;
    this._selected = { pageIdx: -1, matchIdx: -1 };
    this._pageMatches = [];
    this._pageMatchesLength = [];
    this._matchesCountTotal = 0;
    this.#external = {
      pages: new Set(),
      generation: ++this.#externalGeneration,
    };
    this.#updateAllPages(); // the old marks wiped
    this.addMatchPages(pages);
  }

  /** More pages holding matches of the search shown (`showMatches`). */
  addMatchPages(pages) {
    const external = this.#external;
    if (!external) {
      return;
    }
    for (const i of pages) {
      if (external.pages.has(i)) {
        continue;
      }
      external.pages.add(i);
      // Marked now only when it is on screen; others when they are drawn.
      if (this.onIsPageVisible?.(i + 1)) {
        this.ensurePageMatches(i).catch(ex =>
          console.error(`Unable to find the matches on page ${i + 1}`, ex)
        );
      }
    }
  }

  /**
   * The matches on page `pageIndex` (0-based) of the search shown, found on
   * the page's text (read now if needed); false when the page holds none or
   * another search replaced this one meanwhile.
   * @returns {Promise<boolean>}
   */
  async ensurePageMatches(pageIndex) {
    const external = this.#external;
    if (!external?.pages.has(pageIndex) || !this._pdfDocument) {
      return false;
    }
    if (!this._pageMatches[pageIndex]) {
      await this.#ensureExtractText(pageIndex);
      if (this.#external !== external) {
        return false;
      }
      if (!this._pageMatches[pageIndex]) {
        this.#calculateMatch(pageIndex);
      }
    }
    return true;
  }

  /**
   * Shows match `occurrence` (0-based) on page `pageIndex` of the search
   * shown: selected, its page scrolled to and the match into view.
   */
  async selectMatch(pageIndex, occurrence) {
    const external = this.#external;
    if (
      !(await this.ensurePageMatches(pageIndex)) ||
      this.#external !== external
    ) {
      return;
    }
    const count = this._pageMatches[pageIndex]?.length ?? 0;
    const previousPage = this._selected.pageIdx;
    this._selected = {
      pageIdx: pageIndex,
      matchIdx: count ? Math.min(occurrence, count - 1) : -1,
    };
    this._scrollMatches = true;
    if (previousPage !== -1 && previousPage !== pageIndex) {
      this.#updatePage(previousPage);
    }
    if (count === 0) {
      this._linkService.page = pageIndex + 1; // the page at least
    }
    this.#updatePage(pageIndex);
  }

  /** Stops showing the search's matches (`showMatches`). */
  clearMatches() {
    this.#external = null;
    this.#state = null;
    this._highlightMatches = false;
    this._selected = { pageIdx: -1, matchIdx: -1 };
    this._pageMatches = [];
    this._pageMatchesLength = [];
    this.#updateAllPages();
  }

  #onTextLayerRendered({ pageNumber }) {
    if (this.#external?.pages.has(pageNumber - 1)) {
      this.ensurePageMatches(pageNumber - 1).catch(ex =>
        console.error(`Unable to find the matches on page ${pageNumber}`, ex)
      );
    }
  }

  #updatePage(index) {
    if (this._scrollMatches && this._selected.pageIdx === index) {
      // If the page is selected, scroll the page into view, which triggers
      // rendering the page, which adds the text layer. Once the text layer
      // is built, it will attempt to scroll the selected match into view.
      this._linkService.page = index + 1;
    }

    this._eventBus.dispatch("updatetextlayermatches", {
      source: this,
      pageIndex: index,
    });
  }

  #updateAllPages() {
    this._eventBus.dispatch("updatetextlayermatches", {
      source: this,
      pageIndex: -1,
    });
  }

  #nextMatch() {
    const previous = this.#state.findPrevious;
    const currentPageIndex = this._linkService.page - 1;
    const numPages = this._linkService.pagesCount;

    this._highlightMatches = true;

    if (this._dirtyMatch) {
      // Need to recalculate the matches, reset everything.
      this._dirtyMatch = false;
      this._selected.pageIdx = this._selected.matchIdx = -1;
      this._offset.pageIdx = currentPageIndex;
      this._offset.matchIdx = null;
      this._offset.wrapped = false;
      this._resumePageIdx = null;
      this._pageMatches.length = 0;
      this._pageMatchesLength.length = 0;
      this.#visitedPagesCount = 0;
      this._matchesCountTotal = 0;

      this.#updateAllPages(); // Wipe out any previously highlighted matches.

      this.#indexCounts = null;
      const ruledOut =
        numPages === this.textIndex?.numPages ? this.#pagesRuledOut() : null;
      if (this.#indexCounts) {
        this.#updateUIResultsCount();
      }
      for (let k = 0; k < numPages; k++) {
        // With an index, the pages are read from the current one on (in the
        // search direction), so the first match shows first.
        let i = k;
        if (ruledOut) {
          i = previous
            ? (currentPageIndex - k + numPages) % numPages
            : (currentPageIndex + k) % numPages;
        }
        // Start finding the matches as soon as the text is extracted.
        if (this._pendingFindMatches.has(i)) {
          continue;
        }
        this._pendingFindMatches.add(i);
        if (ruledOut?.has(i)) {
          Promise.resolve().then(() => {
            this._pendingFindMatches.delete(i);
            this.#calculateMatch(i, /* ruledOut = */ true);
          });
          continue;
        }
        this.#ensureExtractText(i).then(() => {
          this._pendingFindMatches.delete(i);
          this.#calculateMatch(i);
        });
      }
    }

    // If there's no query there's no point in searching.
    const query = this.#query;
    if (query.length === 0) {
      this.#updateUIState(FindState.FOUND);
      return;
    }
    // If we're waiting on a page, we return since we can't do anything else.
    if (this._resumePageIdx) {
      return;
    }

    const offset = this._offset;
    // Keep track of how many pages we should maximally iterate through.
    this._pagesToSearch = numPages;
    // If there's already a `matchIdx` that means we are iterating through a
    // page's matches.
    if (offset.matchIdx !== null) {
      const numPageMatches = this._pageMatches[offset.pageIdx].length;
      if (
        (!previous && offset.matchIdx + 1 < numPageMatches) ||
        (previous && offset.matchIdx > 0)
      ) {
        // The simple case; we just have advance the matchIdx to select
        // the next match on the page.
        offset.matchIdx = previous ? offset.matchIdx - 1 : offset.matchIdx + 1;
        this.#updateMatch(/* found = */ true);
        return;
      }
      // We went beyond the current page's matches, so we advance to
      // the next page.
      this.#advanceOffsetPage(previous);
    }
    // Start searching through the page.
    this.#nextPageMatch();
  }

  #matchesReady(matches) {
    const offset = this._offset;
    const numMatches = matches.length;
    const previous = this.#state.findPrevious;

    if (numMatches) {
      // There were matches for the page, so initialize `matchIdx`.
      offset.matchIdx = previous ? numMatches - 1 : 0;
      this.#updateMatch(/* found = */ true);
      return true;
    }
    // No matches, so attempt to search the next page.
    this.#advanceOffsetPage(previous);
    if (offset.wrapped) {
      offset.matchIdx = null;
      if (this._pagesToSearch < 0) {
        // No point in wrapping again, there were no matches.
        this.#updateMatch(/* found = */ false);
        // While matches were not found, searching for a page
        // with matches should nevertheless halt.
        return true;
      }
    }
    // Matches were not found (and searching is not done).
    return false;
  }

  #nextPageMatch() {
    if (this._resumePageIdx !== null) {
      console.error("There can only be one pending page.");
    }

    let matches = null;
    do {
      const pageIdx = this._offset.pageIdx;
      matches = this._pageMatches[pageIdx];
      if (!matches) {
        // The matches don't exist yet for processing by `_matchesReady`,
        // so set a resume point for when they do exist.
        this._resumePageIdx = pageIdx;
        break;
      }
    } while (!this.#matchesReady(matches));
  }

  #advanceOffsetPage(previous) {
    const offset = this._offset;
    const numPages = this._linkService.pagesCount;
    offset.pageIdx = previous ? offset.pageIdx - 1 : offset.pageIdx + 1;
    offset.matchIdx = null;

    this._pagesToSearch--;

    if (offset.pageIdx >= numPages || offset.pageIdx < 0) {
      offset.pageIdx = previous ? numPages - 1 : 0;
      offset.wrapped = true;
    }
  }

  #updateMatch(found = false) {
    let state = FindState.NOT_FOUND;
    const wrapped = this._offset.wrapped;
    this._offset.wrapped = false;

    if (found) {
      const previousPage = this._selected.pageIdx;
      this._selected.pageIdx = this._offset.pageIdx;
      this._selected.matchIdx = this._offset.matchIdx;
      state = wrapped ? FindState.WRAPPED : FindState.FOUND;

      // Update the currently selected page to wipe out any selected matches.
      if (previousPage !== -1 && previousPage !== this._selected.pageIdx) {
        this.#updatePage(previousPage);
      }
    }

    this.#updateUIState(state, this.#state.findPrevious);
    if (this._selected.pageIdx !== -1) {
      // Ensure that the match will be scrolled into view.
      this._scrollMatches = true;

      this.#updatePage(this._selected.pageIdx);
    }
  }

  #onPagesEdited({ pagesMapper, type, pageNumbers }) {
    // The text index follows the file's page order: not usable after an edit.
    this.textIndex = null;
    // Matches found elsewhere name pages of the old order: no longer shown.
    if (this.#external && type !== "copy" && type !== "cancelCopy") {
      this.clearMatches();
    }
    this.#indexCounts = null;
    if (this._extractTextPromises.length === 0) {
      return;
    }

    if (type === "copy") {
      const promises = new Map();
      const contents = new Map();
      const diffs = new Map();
      const diacritics = new Map();
      const extracted = new Map();
      for (const pageNum of pageNumbers) {
        promises.set(pageNum, this._extractTextPromises[pageNum - 1]);
        contents.set(pageNum, this._pageContents[pageNum - 1]);
        diffs.set(pageNum, this._pageDiffs[pageNum - 1]);
        diacritics.set(pageNum, this._hasDiacritics[pageNum - 1]);
        extracted.set(pageNum, this.#textExtracted[pageNum - 1]);
      }
      this.#copiedPageData = {
        promises,
        contents,
        diffs,
        diacritics,
        extracted,
      };
      return;
    }

    if (type === "cancelCopy") {
      this.#copiedPageData = null;
      return;
    }

    if (type === "delete") {
      this.#savedPageData = {
        promises: this._extractTextPromises,
        contents: this._pageContents,
        diffs: this._pageDiffs,
        diacritics: this._hasDiacritics,
        extracted: this.#textExtracted,
      };
    }

    if (type === "cancelDelete") {
      this._extractTextPromises = this.#savedPageData.promises;
      this._pageContents = this.#savedPageData.contents;
      this._pageDiffs = this.#savedPageData.diffs;
      this._hasDiacritics = this.#savedPageData.diacritics;
      this.#textExtracted = this.#savedPageData.extracted;
      this.#requeueMissingText();
      return;
    }

    if (type === "cleanSavedData") {
      this.#savedPageData = null;
      return;
    }

    // Cancel any pending find timeout and clear a pending resume page index
    // synchronously. Calling #onFindBarClose() here would schedule its cleanup
    // asynchronously.
    if (this._findTimeout) {
      clearTimeout(this._findTimeout);
      this._findTimeout = null;
    }
    this._resumePageIdx = null;
    this._dirtyMatch = true;
    const prevPromises = this._extractTextPromises;
    const prevContents = this._pageContents;
    const prevDiffs = this._pageDiffs;
    const prevDiacritics = this._hasDiacritics;
    const extractTextPromises = (this._extractTextPromises = []);
    const pageContents = (this._pageContents = []);
    const pageDiffs = (this._pageDiffs = []);
    const hasDiacritics = (this._hasDiacritics = []);
    const prevExtracted = this.#textExtracted;
    const textExtracted = (this.#textExtracted = []);
    for (let i = 1, ii = pagesMapper.pagesNumber; i <= ii; i++) {
      const prevPageNumber = pagesMapper.getPrevPageNumber(i);
      if (prevPageNumber < 0) {
        const src = -prevPageNumber;
        extractTextPromises.push(
          this.#copiedPageData?.promises.get(src) || Promise.resolve()
        );
        pageContents.push(this.#copiedPageData?.contents.get(src) ?? "");
        pageDiffs.push(this.#copiedPageData?.diffs.get(src) ?? null);
        hasDiacritics.push(this.#copiedPageData?.diacritics.get(src) ?? false);
        textExtracted.push(this.#copiedPageData?.extracted.get(src) === true);
        continue;
      }
      extractTextPromises.push(
        prevPromises[prevPageNumber - 1] || Promise.resolve()
      );
      pageContents.push(prevContents[prevPageNumber - 1] ?? "");
      pageDiffs.push(prevDiffs[prevPageNumber - 1] ?? null);
      hasDiacritics.push(prevDiacritics[prevPageNumber - 1] ?? false);
      textExtracted.push(prevExtracted[prevPageNumber - 1] === true);
    }
    this.#requeueMissingText();
    if (this.#state) {
      this.#nextMatch();
    }
  }

  #onFindBarClose(evt) {
    const pdfDocument = this._pdfDocument;
    // Since searching is asynchronous, ensure that the removal of highlighted
    // matches (from the UI) is async too such that the 'updatetextlayermatches'
    // events will always be dispatched in the expected order.
    this._firstPageCapability.promise.then(() => {
      // Only update the UI if the document is open, and is the current one.
      if (
        !this._pdfDocument ||
        (pdfDocument && this._pdfDocument !== pdfDocument)
      ) {
        return;
      }
      // Ensure that a pending, not yet started, search operation is aborted.
      if (this._findTimeout) {
        clearTimeout(this._findTimeout);
        this._findTimeout = null;
      }
      // Abort any long running searches, to avoid a match being scrolled into
      // view *after* the findbar has been closed. In this case `this._offset`
      // will most likely differ from `this._selected`, hence we also ensure
      // that any new search operation will always start with a clean slate.
      if (this._resumePageIdx) {
        this._resumePageIdx = null;
        this._dirtyMatch = true;
      }
      // Avoid the UI being in a pending state when the findbar is re-opened.
      this.#updateUIState(FindState.FOUND);

      this._highlightMatches = false;
      this.#updateAllPages(); // Wipe out any previously highlighted matches.
    });
  }

  #requestMatchesCount() {
    const { pageIdx, matchIdx } = this._selected;
    const indexCounts = this.#indexCounts;
    let current = 0,
      total = this._matchesCountTotal;
    if (indexCounts) {
      total = 0;
      for (const count of indexCounts.values()) {
        total += count;
      }
    }
    if (matchIdx !== -1) {
      for (let i = 0; i < pageIdx; i++) {
        current += this._pageMatches[i]?.length ?? (indexCounts?.get(i) || 0);
      }
      current += matchIdx + 1;
    }
    // When searching starts, this method may be called before the `pageMatches`
    // have been counted (in `#calculateMatch`). Ensure that the UI won't show
    // temporarily broken state when the active find result doesn't make sense.
    if (current < 1 || current > total) {
      current = total = 0;
    }
    return { current, total };
  }

  #updateUIResultsCount() {
    this._eventBus.dispatch("updatefindmatchescount", {
      source: this,
      matchesCount: this.#requestMatchesCount(),
    });
  }

  #updateUIState(state, previous = false) {
    if (
      !this.#updateMatchesCountOnProgress &&
      (this.#visitedPagesCount !== this._linkService.pagesCount ||
        state === FindState.PENDING)
    ) {
      // When this.#updateMatchesCountOnProgress is false we only send an update
      // when everything is ready.
      return;
    }

    this._eventBus.dispatch("updatefindcontrolstate", {
      source: this,
      state,
      previous,
      entireWord: this.#state?.entireWord ?? null,
      matchesCount: this.#requestMatchesCount(),
      rawQuery: this.#state?.query ?? null,
    });
  }
}

export {
  findDrawnCopies,
  FindState,
  getOriginalIndex,
  normalize,
  PDFFindController,
};
