// Types are checked by `npm run typecheck`, Jest only transpiles.
const transform = ['ts-jest', {
  diagnostics: false,
  isolatedModules: true,
  tsconfig: { allowJs: true, module: 'commonjs', target: 'ES2022', esModuleInterop: true },
}];

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/__tests__/**/*.test.ts'],
  transform: { '^.+\\.[tj]s$': transform },
  // homebridge and hap-nodejs are only published as ES modules, transpile them so the tests can use the real services
  transformIgnorePatterns: ['/node_modules/(?!(@homebridge|homebridge)/)'],
  moduleNameMapper: {
    'libraryVersion\\.js$': '<rootDir>/src/__tests__/helpers/libraryVersion.ts',
  },
};
