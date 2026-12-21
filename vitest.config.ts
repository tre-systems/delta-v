import { defineConfig } from 'vitest/config';
import {
  clientCoverageThresholds,
  coverageExclude,
  coverageReporter,
  sharedCoverageThresholds,
} from './vitest.coverage.shared';

export default defineConfig({
  test: {
    exclude: ['e2e/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: coverageExclude,
      reporter: coverageReporter,
      reportsDirectory: './coverage',
      thresholds: {
        ...sharedCoverageThresholds,
        ...clientCoverageThresholds,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'client',
          include: ['src/client/**/*.test.ts'],
          environment: 'jsdom',
        },
      },
      {
        extends: true,
        test: {
          name: 'server-shared',
          include: ['src/server/**/*.test.ts', 'src/shared/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
  },
});
