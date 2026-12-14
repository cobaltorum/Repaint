import { vi } from "vitest";

// Loading the real modules would read the environment and open connections to Redis, PostgreSQL
// and Discord. Every test gets these stand-ins instead.
vi.mock("@root/Env.js", () => ({ env: {} }));
vi.mock("@root/Runtime.js", async () => (await import("./support/Runtime.js")).runtimeModule);
