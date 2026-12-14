# WMS-FRONT

The React/Vite warehouse UI, browser/PWA assets, unit tests, and Playwright smoke tests live here.

The repository root is the shared Node.js toolchain and dependency lockfile. Run `npm run dev`, `npm test`, `npm run lint`, and `npm run build` from the repository root; the root Vite configuration targets this folder and writes the shared production bundle to `dist/`.

The frontend connects to the API in [`../WMS-BACK/supabase`](../WMS-BACK/supabase). It does not duplicate backend schemas or migrations.
