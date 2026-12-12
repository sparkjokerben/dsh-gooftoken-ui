import globals from 'globals'
import { defineConfig } from '../../tools/eslint/base.mjs'

export default [
  ...defineConfig(),
  { files: ['index.js', 'client.js'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['test/**/*.ts'], rules: { '@typescript-eslint/ban-ts-comment': 'off' } },
]
