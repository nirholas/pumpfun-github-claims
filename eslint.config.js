// ESLint flat config. The base is the recommended JavaScript and
// typescript-eslint rule sets; the type-aware rules added on top catch the
// failure this service cares most about, a promise nobody awaits or catches.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    { ignores: ['dist/', 'node_modules/', 'coverage/'] },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        files: ['src/**/*.ts'],
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
        rules: {
            '@typescript-eslint/no-floating-promises': 'error',
            '@typescript-eslint/no-misused-promises': 'error',
            '@typescript-eslint/await-thenable': 'error',
            // `typeof import('...')` stays allowed: tests type modules they load after vi.doMock.
            '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports', disallowTypeAnnotations: false }],
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'all' }],
            'no-console': 'error',
            eqeqeq: ['error', 'always', { null: 'ignore' }],
        },
    },
    {
        // The logger is the one module that writes to the console.
        files: ['src/logger.ts'],
        rules: { 'no-console': 'off' },
    },
    {
        files: ['scripts/**/*.mjs'],
        languageOptions: {
            globals: {
                console: 'readonly', process: 'readonly', fetch: 'readonly', URL: 'readonly',
                AbortSignal: 'readonly', AbortController: 'readonly', WebSocket: 'readonly',
                setTimeout: 'readonly', clearTimeout: 'readonly', Buffer: 'readonly',
            },
        },
    },
);
