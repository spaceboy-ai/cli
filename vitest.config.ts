import { defineConfig } from "vitest/config"

// Several suites shell out to git and tar, and the CI runner is shared: the
// default 5 s wall-clock per-test limit fails under load without any code
// being wrong. A generous bound keeps real hangs failing and slow runners green.
export default defineConfig({
    test: {
        testTimeout: 60_000,
        hookTimeout: 60_000,
        // Suites mock fetch call by call; the anonymous start count would
        // take one of those mocks. tests/telemetry.test.ts turns it back on.
        env: { SPACEBOY_TELEMETRY: "0" },
    },
})
