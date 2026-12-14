// Pilot (#24): flag promises that are neither awaited, returned, nor handed
// to runInBackground, so a write nobody waits for can't come back silently.
// For now only src/services/kitchen/ and only this one rule.
const tseslint = require('typescript-eslint');

module.exports = [
  {
    files: ['src/services/kitchen/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.lint.json',
        tsconfigRootDir: __dirname,
      },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
];
