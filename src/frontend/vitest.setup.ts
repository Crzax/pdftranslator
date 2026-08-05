import '@testing-library/jest-dom/vitest'

// pdf.js needs a worker and canvas, neither of which jsdom provides. Component
// tests stub the renderer; these globals keep imports from throwing.
class NoopWorker {
  postMessage() {}
  terminate() {}
  addEventListener() {}
  removeEventListener() {}
}
globalThis.Worker ??= NoopWorker as unknown as typeof Worker

// jsdom has no canvas implementation. A minimal 2D-context stub lets components
// that render a page proceed to the parts under test (the text layer and the
// highlight overlay) instead of bailing out at a null context.
HTMLCanvasElement.prototype.getContext = (() =>
  ({
    canvas: null,
    save() {},
    restore() {},
    scale() {},
    translate() {},
    transform() {},
    setTransform() {},
    clearRect() {},
    fillRect() {},
    drawImage() {},
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext

// jsdom lacks scrollIntoView, which the reader uses to sync the two panes.
Element.prototype.scrollIntoView ??= function scrollIntoView() {}

// jsdom has no IntersectionObserver. Lazy page rendering depends on it, so the
// stub reports every observed element as visible — components under test then
// take the "render this page" path instead of staying blank.
class ImmediateIntersectionObserver implements IntersectionObserver {
  readonly root = null
  readonly rootMargin = ''
  readonly thresholds: readonly number[] = []

  constructor(private readonly callback: IntersectionObserverCallback) {}

  observe(target: Element) {
    this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    )
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}
globalThis.IntersectionObserver ??=
  ImmediateIntersectionObserver as unknown as typeof IntersectionObserver
