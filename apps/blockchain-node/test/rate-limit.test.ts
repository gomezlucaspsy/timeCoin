import { describe, it, expect } from "vitest";
import { RateLimiter } from "../src/rate-limit.js";

describe("RateLimiter", () => {
  it("allows a burst up to capacity, then refills over time", () => {
    let now = 0;
    const limiter = new RateLimiter(3, 3, () => now);
    expect([limiter.take("a"), limiter.take("a"), limiter.take("a"), limiter.take("a")]).toEqual([true, true, true, false]);
    expect(limiter.take("b")).toBe(true); // independent per key

    now += 20_000; // a third of a minute -> one token back
    expect(limiter.take("a")).toBe(true);
    expect(limiter.take("a")).toBe(false);
  });

  it("forgets clients once their bucket is full again", () => {
    let now = 0;
    const limiter = new RateLimiter(2, 2, () => now);
    limiter.take("a");
    now += 60_000;
    limiter.sweep();
    expect(limiter.size).toBe(0);
  });

  it("treats capacity 0 as disabled", () => {
    const limiter = new RateLimiter(0, 0);
    for (let i = 0; i < 100; i++) expect(limiter.take("a")).toBe(true);
  });
});
