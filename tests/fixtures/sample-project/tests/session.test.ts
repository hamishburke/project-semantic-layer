import { describe, it, expect } from "vitest";
import { SessionManager, isExpired } from "../src/auth/session";
import { TokenSigner } from "../src/auth/token";
import { MemorySessionStore } from "../src/storage/store";

describe("SessionManager", () => {
  it("expires idle sessions", () => {
    // verifies REQ-001
    expect(isExpired({ id: "a", userId: "u", lastSeen: 0 }, 31 * 60 * 1000)).toBe(true);
  });

  it("starts and touches a session", async () => {
    const m = new SessionManager(new MemorySessionStore(), new TokenSigner(["k"]));
    const token = await m.start("u");
    expect(await m.touch(token)).not.toBeNull();
  });
});
