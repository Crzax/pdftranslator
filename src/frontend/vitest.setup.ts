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

if (!HTMLCanvasElement.prototype.getContext) {
  HTMLCanvasElement.prototype.getContext = () => null
}

// jsdom lacks scrollIntoView, which the reader uses to sync the two panes.
Element.prototype.scrollIntoView ??= function scrollIntoView() {}
