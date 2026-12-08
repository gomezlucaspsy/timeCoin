/**
 * In-memory token bucket per client key (IP). Nothing is persisted or logged — buckets
 * are dropped once they refill, so the node never keeps a long-lived IP history
 * (see "No loguear ni retener IPs" in docs/security-and-resilience-roadmap.md).
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Consumes one token; returns false when the client is over its limit. */
  take(key: string): boolean {
    if (this.capacity <= 0) return true; // limit disabled
    const now = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now };
    const elapsedMin = (now - bucket.updatedAt) / 60_000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedMin * this.refillPerMinute);
    bucket.updatedAt = now;
    if (bucket.tokens < 1) {
      this.buckets.set(key, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return true;
  }

  /** Forget buckets that are already full again; call periodically to bound memory. */
  sweep(): void {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      const elapsedMin = (now - bucket.updatedAt) / 60_000;
      if (bucket.tokens + elapsedMin * this.refillPerMinute >= this.capacity) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}
