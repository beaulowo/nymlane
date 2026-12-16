import { createBrowserNymlane } from './sdk.js';

// One document owns one Nym WASM client. Removing it also releases its worker and locks.
if (window.parent !== window) Object.assign(window, { createBrowserNymlane });
