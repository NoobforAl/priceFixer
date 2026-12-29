/**
 * Content script for Price Fixer extension
 * Runs on web pages to find and modify prices
 */

import { PriceFixerContent } from './priceFixerContent';

/**
 * Shared by every copy of this script in the page's isolated world. The
 * background and the popup inject content.js into tabs that may already run
 * it; two live instances would both edit the page and answer the popup.
 */
const scope = globalThis as typeof globalThis & { __priceFixer?: { destroy: () => void } };

let priceFixerInstance: PriceFixerContent | null = null;

function start(): void {
  if (priceFixerInstance) {
    return;
  }

  // The newest copy wins: after an extension update the old one is cut off
  // from the extension APIs.
  scope.__priceFixer?.destroy();
  priceFixerInstance = new PriceFixerContent();
  scope.__priceFixer = priceFixerInstance;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start);
} else {
  start();
}

window.addEventListener('pagehide', () => {
  if (priceFixerInstance) {
    priceFixerInstance.destroy();
    priceFixerInstance = null;
  }
});

// Back / Forward can bring the page back from the cache without running
// content scripts again.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    start();
  }
});
