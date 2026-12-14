Using Node.js 20, Tailwind CSS v3.4.19, and Vite v7.2.4

Tailwind CSS has been set up with the shadcn theme

Setup complete: /mnt/agents/output/app

Components (40+):
  accordion, alert-dialog, alert, aspect-ratio, avatar, badge, breadcrumb,
  button-group, button, calendar, card, carousel, chart, checkbox, collapsible,
  command, context-menu, dialog, drawer, dropdown-menu, empty, field, form,
  hover-card, input-group, input-otp, input, item, kbd, label, menubar,
  navigation-menu, pagination, popover, progress, radio-group, resizable,
  scroll-area, select, separator, sheet, sidebar, skeleton, slider, sonner,
  spinner, switch, table, tabs, textarea, toggle-group, toggle, tooltip

Usage:
  import { Button } from '@/components/ui/button'
  import { Card, CardHeader, CardTitle } from '@/components/ui/card'

Linked project structure:
  WMS-FRONT/src/components/       Shared React and UI components
  WMS-FRONT/src/pages/            Warehouse workflows and screens
  WMS-FRONT/src/lib/              WMS logic, local data and API clients
  WMS-FRONT/src/__tests__/        Frontend unit tests
  WMS-FRONT/e2e/                  Browser smoke tests
  WMS-FRONT/index.html            Web/PWA entry point
  WMS-BACK/supabase/              Edge Functions and database migrations
  WMS-APP/src-tauri/              Tauri desktop/native project
  package.json                    Shared linked toolchain and scripts