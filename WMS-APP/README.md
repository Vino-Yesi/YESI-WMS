# WMS-APP

The native desktop shell and platform packaging configuration live in [`src-tauri/`](src-tauri/). It wraps the same frontend build from [`../WMS-FRONT`](../WMS-FRONT), so web and desktop behavior share one UI implementation instead of maintaining copied application data.

Run `npm run tauri:dev` or `npm run tauri:build` from the repository root. The Tauri bundle consumes the root `dist/` output produced by the shared Vite build.
