import { useState, useEffect, useRef } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import Sidebar, { useSidebarWidthPx } from './Sidebar';
import TopBar from './TopBar';
import QuickNotes from './QuickNotes';
import { ScanLine } from 'lucide-react';
import { useAppStore } from '@/lib/store';
import { safeMatchMedia } from '@/lib/safeStorage';
import { installBarcodeNavigateListener, type BarcodeTarget } from '@/lib/barcodeNavigate';

/** Route that owns the scanning UX — the global router stands down there. */
const SCANNER_ROUTE = '/barcode-scanner';

export default function Layout() {
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [scanToast, setScanToast] = useState<BarcodeTarget | null>(null);
  const scanToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const density = useAppStore((s) => s.density);
  const sidebarWidth = useSidebarWidthPx();
  const compact = density === 'compact';

  // Barcode-first navigation (roadmap gap #9): one global HID-scanner listener.
  // Keystrokes outside form fields are buffered; a recognized code jumps the
  // operator to the owning work surface. Suppressed on the scanner page and
  // while typing in any field.
  useEffect(() => {
    const cleanup = installBarcodeNavigateListener({
      navigate,
      isSuppressed: () => window.location.hash.startsWith(`#${SCANNER_ROUTE}`) || window.location.pathname === SCANNER_ROUTE,
      onScan: (target) => {
        if (scanToastTimer.current) clearTimeout(scanToastTimer.current);
        setScanToast(target.kind === 'unknown' ? null : target);
        scanToastTimer.current = setTimeout(() => setScanToast(null), 2600);
      },
    });
    return () => {
      cleanup();
      if (scanToastTimer.current) clearTimeout(scanToastTimer.current);
    };
  }, [navigate]);

  useEffect(() => {
    setMobileSidebarOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    document.documentElement.dataset.density = density;
    return () => {
      delete document.documentElement.dataset.density;
    };
  }, [density]);

  useEffect(() => {
    document.documentElement.classList.add('h-full');
    document.body.classList.add('h-full', 'overflow-hidden');
    const root = document.getElementById('root');
    if (root) root.classList.add('h-full');
    return () => {
      document.documentElement.classList.remove('h-full');
      document.body.classList.remove('h-full', 'overflow-hidden');
      if (root) root.classList.remove('h-full');
    };
  }, []);

  useEffect(() => {
    const standalone =
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true ||
      safeMatchMedia('(display-mode: standalone)');
    document.body.classList.toggle('pwa-standalone', standalone);
    return () => document.body.classList.remove('pwa-standalone');
  }, []);

  return (
    <div
      className="flex h-[100dvh] w-screen max-w-[100vw] overflow-hidden bg-void"
      style={{
        paddingTop: 'var(--safe-top)',
        paddingLeft: 'var(--safe-left)',
        paddingRight: 'var(--safe-right)',
        // bottom safe area applied on scroll content / install toast
      }}
    >
      <Sidebar mobileOpen={mobileSidebarOpen} onClose={() => setMobileSidebarOpen(false)} />
      <TopBar
        onMenuToggle={() => setMobileSidebarOpen((prev) => !prev)}
        sidebarWidth={sidebarWidth}
      />
      <main
        className="relative flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col"
        style={{
          marginTop: 'calc(3rem + var(--boot-banner-offset, 0px))',
          maxHeight: 'calc(100dvh - 3rem - var(--boot-banner-offset, 0px) - var(--safe-top) - var(--safe-bottom))',
        }}
      >
        <div className="hidden lg:block fixed bottom-0 pointer-events-none" style={{ width: sidebarWidth, top: 'var(--boot-banner-offset, 0px)' }} aria-hidden />
        <div className="flex-1 min-h-0 overflow-auto">
          <style>{`
            @media (min-width: 1024px) {
              main > div.flex-1 { padding-left: ${sidebarWidth}px; }
            }
          `}</style>
          <div
              key={location.pathname}
              className={`h-full min-h-0 ${compact ? 'p-1.5 sm:p-3' : 'p-2 sm:p-4 lg:p-5'} pb-[max(0.5rem,env(safe-area-inset-bottom))]`}
            >
              <Outlet />
            </div>
        </div>
      </main>
      {scanToast && (
        <div
          className="fixed bottom-4 right-4 z-[60] flex items-center gap-2 rounded-lg border border-accent-sky/40 bg-accent-sky/10 px-3 py-2 text-xs text-accent-sky shadow-lg backdrop-blur pointer-events-none"
          role="status"
        >
          <ScanLine className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="font-mono">{scanToast.code}</span>
          <span className="text-text-secondary">→ {scanToast.label}</span>
        </div>
      )}
      <QuickNotes />
    </div>
  );
}
