/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  // Transpile only: type errors are caught once for the whole project by
  // `npm run typecheck` instead of being re-checked by every jest worker.
  transform: {
    "^.+\\.tsx?$": ["ts-jest", { isolatedModules: true }],
  },
  roots: ["<rootDir>/src"],
  testMatch: [
    "<rootDir>/src/**/*.test.ts",
    "<rootDir>/src/**/__tests__/**/*.ts",
  ],
  testPathIgnorePatterns: [
    "<rootDir>/dist/",
    "<rootDir>/node_modules/",
    ".*\\.d\\.ts$",
  ],
  modulePathIgnorePatterns: ["<rootDir>/dist/"],
  moduleNameMapper: {
    "^uuid$": "<rootDir>/src/__mocks__/uuid.ts",
    "^@noble/ed25519$": "<rootDir>/src/__mocks__/@noble/ed25519.ts",
    "^uint8array-extras$": "<rootDir>/src/__mocks__/uint8array-extras.ts",
  },
  testTimeout: 30000,
  globalSetup: "<rootDir>/jest.setup.js",
  globalTeardown: "<rootDir>/jest.teardown.js",
};