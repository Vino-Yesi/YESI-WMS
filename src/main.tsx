import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App.tsx'
import { installResilienceNet } from '@/lib/resilience'
import { bootMaintenanceSweep } from '@/lib/maintenance'

// Global runtime-error net — must be installed before any page code runs.
installResilienceNet()

// Data-retention sweep (runs at most once per 24 h; see maintenance.ts).
void bootMaintenanceSweep()

// Service worker is now handled automatically by vite-plugin-pwa

createRoot(document.getElementById('root')!).render(
  <BrowserRouter>
    <App />
  </BrowserRouter>,
)
