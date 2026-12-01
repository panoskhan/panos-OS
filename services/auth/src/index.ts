import { createHash, timingSafeEqual } from "node:crypto";

/** A bad KHAN_API_KEYS. The message never contains a key. */
export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigError";
  }
}

export type ApiRole = "admin" | "operator" | "reader";

export interface Principal {
  /** The name from the key's pair. It is what the audit log records as the actor. */
  name: string;
  /** Authorization role. Legacy name:key entries retain admin access for compatibility. */
  role: ApiRole;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const RESERVED_NAMES = new Set(["system", "anonymous"]);
const ROLES = new Set<ApiRole>(["admin", "operator", "reader"]);
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

interface KeyEntry {
  name: string;
  role: ApiRole;
  digest: Buffer;
}

/**
 * API-key authentication. KHAN_API_KEYS accepts legacy name:key pairs (admin role) and
 * explicit name@role:key pairs. Keys may contain colons but not whitespace.
 */
export class ApiKeyAuth {
  private constructor(private readonly keys: readonly KeyEntry[]) {}

  static disabled(): ApiKeyAuth {
    return new ApiKeyAuth([]);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): ApiKeyAuth {
    return ApiKeyAuth.parse(env.KHAN_API_KEYS);
  }

  /** Throws AuthConfigError for anything malformed: a half-configured auth must not silently turn into no auth. */
  static parse(raw: string | undefined): ApiKeyAuth {
    const entries = (raw ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
    const keys: KeyEntry[] = [];
    const seenNames = new Set<string>();
    const seenDigests = new Set<string>();

    entries.forEach((entry, index) => {
      const position = index + 1;
      const colon = entry.indexOf(":");
      const identity = colon === -1 ? "" : entry.slice(0, colon).trim();
      const key = colon === -1 ? "" : entry.slice(colon + 1).trim();

      // Legacy name:key is always parsed literally (including colons in the key).
      // Explicit roles use name@role:key; '@' was never valid in legacy names,
      // so this form cannot reinterpret an existing credential.
      const separator = identity.indexOf("@");
      const name = separator === -1 ? identity : identity.slice(0, separator);
      const roleText = separator === -1 ? "" : identity.slice(separator + 1);
      const role = separator === -1 ? "admin" : roleText as ApiRole;

      if (!name || !key || (separator !== -1 && (!roleText || !ROLES.has(role)))) {
        throw new AuthConfigError(`KHAN_API_KEYS entry ${position} must look like name:key or name@role:key`);
      }
      if (/\\s/.test(key)) throw new AuthConfigError(`KHAN_API_KEYS entry ${position}: the key must not contain spaces`);
      if (!NAME_PATTERN.test(name)) {
        throw new AuthConfigError(`KHAN_API_KEYS entry ${position}: the name must start with a letter or digit and use only letters, digits, '_' , '.' and '-' (up to 64 characters)`);
      }
      if (RESERVED_NAMES.has(name.toLowerCase())) throw new AuthConfigError(`KHAN_API_KEYS entry ${position}: the name '${name}' is reserved`);
      if (seenNames.has(name.toLowerCase())) throw new AuthConfigError(`KHAN_API_KEYS entry ${position}: the name '${name}' is used twice`);

      const keyDigest = digest(key);
      if (seenDigests.has(keyDigest.toString("hex"))) throw new AuthConfigError(`KHAN_API_KEYS entry ${position} uses the same key as an earlier entry`);
      seenNames.add(name.toLowerCase());
      seenDigests.add(keyDigest.toString("hex"));
      keys.push({ name, role, digest: keyDigest });
    });;

    return new ApiKeyAuth(keys);
  }

  get enabled(): boolean {
    return this.keys.length > 0;
  }

  /** The configured names, for the startup message. Never the keys. */
  names(): string[] {
    return this.keys.map((key) => key.name);
  }

  /** Constant-time digest comparison against every configured key. */
  authenticate(presented: string | undefined): Principal | null {
    if (!this.enabled || !presented) return null;
    const attempt = digest(presented);
    let matched: KeyEntry | null = null;
    for (const key of this.keys) {
      if (timingSafeEqual(attempt, key.digest)) matched = key;
    }
    return matched ? { name: matched.name, role: matched.role } : null;
  }
}

/** The key from an `Authorization: Bearer <key>` header, or undefined. */
export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1];
}

/**
 * Role policy for the HTTP API. Reader keys are strictly read-only. Operator keys may
 * create operational work, but cannot cancel or approve/reject gated work,
 * change model settings, or administer scheduled/background resources.
 */
export function roleAllows(role: ApiRole, method: string, pathname: string): boolean {
  if (role === "admin") return true;
  const verb = method.toUpperCase();
  if (["GET", "HEAD", "OPTIONS"].includes(verb)) return true;
  if (role === "reader") return false;
  if (verb === "POST" && pathname === "/v1/tasks") return true;
  return false;
}
