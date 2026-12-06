/**
 * Per-marketplace token-bucket rate limiter.
 *
 * The three marketplaces throttle per-method with hard 429s and temporary
 * bans. Every outbound request must acquire a token here BEFORE it goes out;
 * the gateway translates an exhausted bucket into a short local wait (or a
 * rejection when the caller cannot wait) instead of burning vendor quota.
 */

import type { RateLimitConfig } from './types';
import { DEFAULT_RATE_LIMITS } from './types';
import type { MarketplaceId } from './types';

interface Bucket {
  tokens: number;
  lastRefill: number;
  config: RateLimitConfig;
}

export class RateLimiter {
  private buckets = new Map<MarketplaceId, Bucket>();

  configure(marketplace: MarketplaceId, config: RateLimitConfig): void {
    this.buckets.set(marketplace, {
      tokens: config.burst,
      lastRefill: Date.now(),
      config,
    });
  }

  getBucket(marketplace: MarketplaceId): Bucket {
    let bucket = this.buckets.get(marketplace);
    if (!bucket) {
      bucket = {
        tokens: DEFAULT_RATE_LIMITS[marketplace].burst,
        lastRefill: Date.now(),
        config: DEFAULT_RATE_LIMITS[marketplace],
      };
      this.buckets.set(marketplace, bucket);
    }
    return bucket;
  }

  private refill(bucket: Bucket): void {
    const now = Date.now();
    const elapsed = now - bucket.lastRefill;
    if (elapsed <= 0) return;
    const rate = bucket.config.burst / bucket.config.windowMs;
    bucket.tokens = Math.min(bucket.config.burst, bucket.tokens + elapsed * rate);
    bucket.lastRefill = now;
  }

  /**
   * Try to consume one token immediately.
   * Returns `waitMs` (0 when the token was granted).
   */
  tryAcquire(marketplace: MarketplaceId): { granted: boolean; waitMs: number } {
    const bucket = this.getBucket(marketplace);
    this.refill(bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { granted: true, waitMs: 0 };
    }
    const rate = bucket.config.burst / bucket.config.windowMs;
    const deficit = 1 - bucket.tokens;
    return { granted: false, waitMs: Math.ceil(deficit / rate) };
  }

  /** Snapshot for dashboards: tokens left / burst. */
  status(marketplace: MarketplaceId): { available: number; burst: number; windowMs: number } {
    const bucket = this.getBucket(marketplace);
    this.refill(bucket);
    return {
      available: bucket.tokens,
      burst: bucket.config.burst,
      windowMs: bucket.config.windowMs,
    };
  }
}

export const rateLimiter = new RateLimiter();
