import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', 'releases', 'playwright-report', 'test-results', 'WMS-APP/src-tauri/target']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    rules: {
      // Standard React 19 + Dexie async data-loading patterns
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/purity': 'off',
      'react-hooks/static-components': 'off',
      'react-hooks/immutability': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      'no-useless-escape': 'warn',
    },
  },
  {
    files: [
      'WMS-FRONT/src/components/ui/**/*.{ts,tsx}',
      'WMS-FRONT/src/lib/*auth*.tsx',
      'WMS-FRONT/src/lib/i18n.tsx',
      'WMS-FRONT/src/lib/motion.tsx',
    ],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
])
