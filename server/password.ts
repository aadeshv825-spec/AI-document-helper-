import crypto from 'crypto';

// The single password-hashing scheme every write path uses, so the
// development in-memory store and the PostgreSQL store can never drift
// apart on how a password is hashed.
export const PASSWORD_ITERATIONS = 310000;

export function hashPassword(password: string, salt: string): string {
  return crypto.pbkdf2Sync(password, salt, PASSWORD_ITERATIONS, 64, 'sha512').toString('hex');
}
