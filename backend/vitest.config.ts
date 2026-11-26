import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// The files share one database and one fork, and some move the fork's clock, so their order is fixed.
class ByName extends BaseSequencer { async sort(f: TestSpecification[]) { return [...f].sort((a, b) => a.moduleId.localeCompare(b.moduleId)); } }

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/env.ts"],
    testTimeout: 180_000,
    hookTimeout: 240_000,
    fileParallelism: false,
    sequence: { sequencer: ByName },
    pool: "forks",
  },
});
