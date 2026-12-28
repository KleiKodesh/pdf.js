/* Copyright 2026 KleiKodesh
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

import { AnnotationStorage } from "./annotation_storage.js";
import { DOMFilterFactory } from "./dom_filter_factory.js";
import { PageViewport } from "./page_viewport.js";
import { RenderingCancelledException } from "./display_utils.js";

/**
 * @typedef {object} StartPage
 * @property {number} pageNumber
 * @property {Array<number>} view
 * @property {number} rotate
 * @property {number} userUnit
 * @property {number} [rotation] - The total rotation the picture was drawn at.
 * @property {ImageBitmap} [picture] - The page's drawn canvas.
 * @property {object} [textContent] - What the page's text layer was built from.
 */

/**
 * @typedef {object} StartDocumentParameters
 * @property {number} numPages
 * @property {Array<string | null>} fingerprints
 * @property {Array<StartPage>} pages - Page 1 (at least its size) and the pages
 *   that were on screen.
 * @property {HTMLDocument} [ownerDocument]
 */

const DOCUMENT_METHODS = [
  "cleanup",
  "extractPages",
  "getAnnotationsByType",
  "getAttachments",
  "getCalculationOrderIds",
  "getData",
  "getDestination",
  "getDestinations",
  "getDownloadInfo",
  "getFieldObjects",
  "getJSActions",
  "getMarkInfo",
  "getMetadata",
  "getOpenAction",
  "getOptionalContentConfig",
  "getOutline",
  "getPageIndex",
  "getPageLabels",
  "getPageLayout",
  "getPageMode",
  "getPermissions",
  "getViewerPreferences",
  "hasJSActions",
  "saveDocument",
];

const PAGE_METHODS = [
  "getAnnotations",
  "getJSActions",
  "getStructTree",
  "getTextContent",
  "getXfa",
];

/**
 * `target` until the real object is there; what it doesn't have itself comes
 * from the real one. `methods` are asynchronous: called earlier, they wait.
 */
function standIn(target, methods, real, getReal) {
  const waiting = new Map(
    methods.map(name => [
      name,
      async (...args) => (await real())[name](...args),
    ])
  );
  return new Proxy(target, {
    get(_, name) {
      if (name in target) {
        const value = target[name];
        return typeof value === "function" ? value.bind(target) : value;
      }
      if (waiting.has(name)) {
        return waiting.get(name);
      }
      const object = getReal();
      const value = object?.[name];
      return typeof value === "function" ? value.bind(object) : value;
    },
    set(_, name, value) {
      const object = getReal();
      if (object && !(name in target)) {
        object[name] = value;
      } else {
        target[name] = value;
      }
      return true;
    },
  });
}

/** A render task that starts once the real page is there. */
class WaitingRenderTask {
  #capability = Promise.withResolvers();

  #cancelled = false;

  #task = null;

  onContinue = null;

  onError = null;

  onFrame = null;

  constructor(getPage, params) {
    getPage()
      .then(page => {
        if (this.#cancelled) {
          return undefined;
        }
        const task = (this.#task = page.render(params));
        task.onContinue = cont =>
          this.onContinue ? this.onContinue(cont) : cont();
        task.onFrame = () => this.onFrame?.();
        task.onError = error => this.onError?.(error);
        return task.promise;
      })
      .then(this.#capability.resolve, this.#capability.reject);
  }

  get promise() {
    return this.#capability.promise;
  }

  get isWorkerRendering() {
    return this.#task?.isWorkerRendering ?? false;
  }

  get separateAnnots() {
    return this.#task?.separateAnnots ?? false;
  }

  get recordedBBoxes() {
    return this.#task?.recordedBBoxes ?? null;
  }

  get imageCoordinates() {
    return this.#task?.imageCoordinates ?? null;
  }

  cancel(extraDelay = 0) {
    this.#cancelled = true;
    if (this.#task) {
      this.#task.cancel(extraDelay);
      return;
    }
    const error = new RenderingCancelledException(
      "Rendering cancelled, the page was not loaded yet.",
      extraDelay
    );
    this.#capability.reject(error);
    this.onError?.(error);
  }
}

class StartPageSource {
  #getPage;

  #getRealPage;

  #ownerDocument;

  #page;

  constructor(page, getPage, getRealPage, ownerDocument) {
    this.#getRealPage = getRealPage;
    this.#ownerDocument = ownerDocument;
    this.#page = page;
    this.#getPage = getPage;
    this.isPureXfa = false;
    this.pageNumber = page.pageNumber;
    this.recordedBBoxes = null;
    this.rotate = page.rotate;
    this.userUnit = page.userUnit;
    this.view = page.view;
  }

  getViewport({
    scale,
    rotation = this.rotate,
    offsetX = 0,
    offsetY = 0,
    dontFlip = false,
  } = {}) {
    return new PageViewport({
      viewBox: this.view,
      userUnit: this.userUnit,
      scale,
      rotation,
      offsetX,
      offsetY,
      dontFlip,
    });
  }

  /** The saved picture when it is this very drawing, else the real page. */
  render(params) {
    const { picture, rotation } = this.#page;
    const { canvas, viewport, isEditing } = params;
    if (
      !picture ||
      !canvas ||
      isEditing ||
      viewport.rotation !== rotation ||
      viewport.offsetX ||
      viewport.offsetY ||
      canvas.width !== picture.width ||
      canvas.height !== picture.height
    ) {
      return new WaitingRenderTask(this.#getPage, params);
    }
    canvas.getContext("2d", { alpha: false }).drawImage(picture, 0, 0);
    return {
      promise: Promise.resolve(),
      cancel() {},
      isWorkerRendering: false,
      separateAnnots: false,
      recordedBBoxes: null,
      imageCoordinates: null,
    };
  }

  /**
   * The picture is shown before its text is laid out: thousands of text runs
   * hold the page up. (A window that isn't shown has no animation frames.)
   */
  #nextPaint() {
    const view = this.#ownerDocument.defaultView;
    return new Promise(resolve => {
      view.requestAnimationFrame(() => setTimeout(resolve));
      setTimeout(resolve, 100);
    });
  }

  streamTextContent(params) {
    const { textContent } = this.#page;
    const getPage = this.#getPage;
    const shown = textContent && this.#nextPaint();
    let reader = null,
      cancelled = false;
    return new ReadableStream({
      async pull(controller) {
        if (textContent) {
          await shown;
          controller.enqueue(textContent);
          controller.close();
          return;
        }
        if (!reader) {
          const page = await getPage();
          if (cancelled) {
            return;
          }
          reader = page.streamTextContent(params).getReader();
        }
        const { value, done } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
      cancel(reason) {
        cancelled = true;
        return reader?.cancel(reason);
      },
    });
  }

  /** A later drawing comes from the real page. */
  releasePicture() {
    this.#page.picture?.close();
    this.#page.picture = null;
  }

  cleanup(resetStats) {
    // Shown and idle by now.
    this.releasePicture();
    return this.#getRealPage()?.cleanup(resetStats) ?? true;
  }
}

/**
 * Stands in for a document that is still being opened, from what was saved of
 * it: the viewer starts on it at once, with its pages, place, the drawn pages
 * and their text; everything else is answered by the real document as soon as
 * `attach` hands it over. The viewer keeps this object, so its pages stay.
 */
class PDFStartDocument {
  #capability = Promise.withResolvers();

  #fontsIn = null;

  #pages = new Map();

  #real = null;

  #sources = [];

  constructor({
    numPages,
    fingerprints,
    pages,
    ownerDocument = globalThis.document,
  }) {
    this.annotationStorage = new AnnotationStorage();
    this.filterFactory = new DOMFilterFactory({
      docId: `start_${fingerprints[0]}`,
      ownerDocument,
    });
    this.fingerprints = fingerprints;
    this.isPureXfa = false;
    this.numPages = numPages;
    this.loadingParams = { disableAutoFetch: true, enableXfa: false };

    for (const page of pages) {
      const { pageNumber } = page;
      let realPage = null;
      const getPage = async () =>
        (realPage ||= await (
          await this.#capability.promise
        ).getPage(pageNumber));
      const source = new StartPageSource(
        page,
        getPage,
        () => realPage,
        ownerDocument
      );
      this.#sources.push(source);
      this.#pages.set(
        pageNumber,
        standIn(source, PAGE_METHODS, getPage, () => realPage)
      );
    }
    const { promise } = this.#capability,
      isOpen = () => !!this.#real;
    this.document = standIn(
      {
        /** Until the real document is here: a promise for it. */
        get opening() {
          return isOpen() ? null : promise;
        },
        annotationStorage: this.annotationStorage,
        filterFactory: this.filterFactory,
        fingerprints,
        isPureXfa: false,
        loadingParams: this.loadingParams,
        numPages,
        useFontsIn: doc => {
          this.#fontsIn = doc;
          this.#real?.useFontsIn?.(doc);
        },
        getPage: async pageNumber =>
          this.#pages.get(pageNumber) ??
          (await this.#capability.promise).getPage(pageNumber),
      },
      DOCUMENT_METHODS,
      () => this.#capability.promise,
      () => this.#real
    );
  }

  /**
   * The real document is open.
   * @returns {boolean} False when it is another one (or one with an XFA form):
   *   nothing is handed over, and the viewer needs it by `setDocument`.
   */
  attach(pdfDocument) {
    if (
      pdfDocument.isPureXfa ||
      pdfDocument.numPages !== this.numPages ||
      pdfDocument.fingerprints.some((f, i) => f !== this.fingerprints[i])
    ) {
      return false;
    }
    pdfDocument.adoptAnnotationStorage(this.annotationStorage);
    if (this.#fontsIn) {
      pdfDocument.useFontsIn?.(this.#fontsIn);
    }
    this.#real = pdfDocument;
    this.#capability.resolve(pdfDocument);
    return true;
  }

  /** @type {Array<number>} The pages it has itself. */
  get pageNumbers() {
    return [...this.#pages.keys()];
  }

  /** The saved pictures were shown: later drawings are the real page's. */
  releasePictures() {
    for (const source of this.#sources) {
      source.releasePicture();
    }
  }

  /**
   * The document could not be opened, or is no longer wanted. What still waits
   * for it never gets an answer: the opener reports a failure, once.
   */
  destroy() {
    this.releasePictures();
    this.filterFactory.destroy();
  }
}

export { PDFStartDocument };
