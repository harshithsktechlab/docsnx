export class RateLimiter {
  private cache: Map<string, { count: number; resetTime: number }>;
  private limit: number;
  private windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.cache = new Map();
    this.limit = limit;
    this.windowMs = windowMs;
  }

  check(ip: string): { success: boolean; remaining: number; resetTime: number } {
    const now = Date.now();
    let record = this.cache.get(ip);

    // Clean up old records periodically or on access
    if (record && now > record.resetTime) {
      this.cache.delete(ip);
      record = undefined;
    }

    if (!record) {
      record = { count: 0, resetTime: now + this.windowMs };
      this.cache.set(ip, record);
    }

    record.count++;

    // Random cleanup to prevent memory leak (1% chance on access)
    if (Math.random() < 0.01) {
      for (const [key, val] of this.cache.entries()) {
        if (now > val.resetTime) {
          this.cache.delete(key);
        }
      }
    }

    return {
      success: record.count <= this.limit,
      remaining: Math.max(0, this.limit - record.count),
      resetTime: record.resetTime,
    };
  }
}

// Auth limits: 10 requests per 15 minutes
export const authRateLimiter = new RateLimiter(10, 15 * 60 * 1000);

// Signup-time discount preview: unauthenticated, so it gets its own bucket.
// Sharing authRateLimiter would let a few Apply presses burn the caller's
// registration budget and lock them out of signing up.
export const discountPreviewRateLimiter = new RateLimiter(15, 15 * 60 * 1000);

// Signed-in credential changes (POST /api/account/password, and /api/account/profile
// when it re-checks the current password). Keyed by USER id, not IP: the caller is
// already authenticated, and what is being protected is the password check — a
// stolen session must not be able to use these routes to guess the current password.
export const accountSecretRateLimiter = new RateLimiter(8, 15 * 60 * 1000);

// Search-log writes (POST /api/search/track). Keyed by USER id. One call per
// finished search, so a person never comes near this; a script hammering the
// route to fill the log does.
export const searchTrackRateLimiter = new RateLimiter(120, 60 * 1000);

// Forgot-password code requests (POST /api/auth/forgot-password), keyed by IP.
// Its own bucket so a burst of reset requests cannot spend the budget login
// shares in `authRateLimiter` and lock someone out of signing in. Every
// accepted request can send a WhatsApp message, so this also bounds cost.
export const passwordResetRequestRateLimiter = new RateLimiter(10, 15 * 60 * 1000);

// Forgot-password code entry (POST /api/auth/forgot-password/verify), keyed by
// IP. Wider than the request bucket: one person legitimately mistypes a few
// times, and several people can share an office address. The real guard on a
// single code is its attempt counter in the database; this bounds a script
// that rotates through many accounts from one address.
export const passwordResetVerifyRateLimiter = new RateLimiter(20, 15 * 60 * 1000);

// Messages sent per PERSON, keyed by the subject id, so a script that rotates
// IPs still cannot make one handset buzz all day. Silent when exceeded — the
// route answers as if it had sent, because saying otherwise tells a stranger
// the account exists.
export const passwordResetSendRateLimiter = new RateLimiter(5, 60 * 60 * 1000);

// Previewing a picked file that needs converting (POST /api/documents/preview).
// Keyed by USER id. Each page turned on a phone is one call.
export const filePreviewRateLimiter = new RateLimiter(60, 60 * 1000);
