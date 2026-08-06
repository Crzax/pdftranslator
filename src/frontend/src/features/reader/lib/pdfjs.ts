/** pdf.js setup, isolated so the worker wiring lives in one place. */

import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'

// Vite resolves this to a hashed asset URL; the worker must match the API version.
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'

export function loadDocument(url: string): Promise<PDFDocumentProxy> {
  return pdfjs.getDocument({ url, isEvalSupported: false }).promise
}

export { pdfjs }
