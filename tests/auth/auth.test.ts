import assert from "node:assert/strict";
import test from "node:test";
import { ApiKeyAuth, AuthConfigError, bearerToken } from "../../services/auth/src/index";

const EXAMPLE = "admin:secret123,readonly:readkey456";

test("the example from the spec parses into two named keys", () => {
  const auth = ApiKeyAuth.parse(EXAMPLE);

  assert.equal(auth.enabled, true);
  assert.deepEqual(auth.names(), ["admin", "readonly"]);
  assert.deepEqual(auth.authenticate("secret123"), { name: "admin", role: "admin" });
  assert.deepEqual(auth.authenticate("readkey456"), { name: "readonly", role: "admin" }, "legacy name:key entries retain full access until explicitly assigned a role");
});

test("nothing configured means auth is off", () => {
  for (const raw of [undefined, "", "   ", ",", " , ,"]) {
    const auth = ApiKeyAuth.parse(raw);
    assert.equal(auth.enabled, false, JSON.stringify(raw));
    assert.deepEqual(auth.names(), []);
    assert.equal(auth.authenticate("anything"), null);
  }
  assert.equal(ApiKeyAuth.disabled().enabled, false);
  assert.equal(ApiKeyAuth.fromEnv({}).enabled, false);
  assert.equal(ApiKeyAuth.fromEnv({ KHAN_API_KEYS: "" }).enabled, false);
  assert.equal(ApiKeyAuth.fromEnv({ KHAN_API_KEYS: EXAMPLE }).enabled, true);
});

test("whitespace and stray commas are tolerated, and a key may contain colons", () => {
  const auth = ApiKeyAuth.parse(" admin : secret123 ,, svc:abc:def:ghi , ");

  assert.deepEqual(auth.names(), ["admin", "svc"]);
  assert.deepEqual(auth.authenticate("secret123"), { name: "admin", role: "admin" }, "spaces around the name and the key are ignored");
  assert.deepEqual(auth.authenticate("abc:def:ghi"), { name: "svc", role: "admin" });
});

test("only an exact key authenticates", () => {
  const auth = ApiKeyAuth.parse(EXAMPLE);

  for (const wrong of ["", "secret12", "secret1234", "SECRET123", "secret123 ", "xsecret123", "readkey456secret123", "admin", "admin:secret123", "\u0000"]) {
    assert.equal(auth.authenticate(wrong), null, JSON.stringify(wrong));
  }
  assert.equal(auth.authenticate(undefined), null);
  assert.equal(ApiKeyAuth.disabled().authenticate("secret123"), null, "a disabled auth authenticates nobody (the caller skips it)");
});

test("keys of very different lengths compare without error", () => {
  const auth = ApiKeyAuth.parse(`short:a,long:${"k".repeat(5000)}`);

  assert.deepEqual(auth.authenticate("a"), { name: "short", role: "admin" });
  assert.deepEqual(auth.authenticate("k".repeat(5000)), { name: "long", role: "admin" });
  assert.equal(auth.authenticate("k".repeat(5001)), null);
  assert.equal(auth.authenticate("ab"), null);
});

test("malformed entries are rejected, and the error names the entry but never shows a key", () => {
  const cases: Array<[string, RegExp]> = [
    ["admin", /entry 1 must look like name:key/],
    ["admin:", /entry 1 must look like name:key/],
    [":supersecretkey", /entry 1 must look like name:key/],
    ["ok:okkey1234,brokenentrywithsecret", /entry 2 must look like name:key/],
    ["admin:super secret key", /entry 1: the key must not contain spaces/],
    ["bad name:supersecretkey", /entry 1: the name must start with a letter or digit/],
    ["-lead:supersecretkey", /entry 1: the name must start with a letter or digit/],
    ["a/b:supersecretkey", /entry 1: the name must start with a letter or digit/],
    [`${"n".repeat(65)}:supersecretkey`, /the name must start with a letter or digit/],
    ["system:supersecretkey", /entry 1: the name 'system' is reserved/],
    ["Anonymous:supersecretkey", /entry 1: the name 'Anonymous' is reserved/],
    ["admin:supersecretkey,ADMIN:othersecretkey", /entry 2: the name 'ADMIN' is used twice/],
    ["admin:supersecretkey,other:supersecretkey", /entry 2 uses the same key as an earlier entry/]
  ];

  for (const [raw, expected] of cases) {
    assert.throws(
      () => ApiKeyAuth.parse(raw),
      (error: unknown) => {
        assert.ok(error instanceof AuthConfigError, raw);
        assert.match(error.message, expected, raw);
        assert.ok(!/secretkey|secret1|entrywithsecret/.test(error.message), `the error leaked a key: ${error.message}`);
        return true;
      },
      raw
    );
  }
});

test("names are accepted with letters, digits, underscore, dot and dash", () => {
  const auth = ApiKeyAuth.parse("ci-bot_2.prod:key-one,9lives:key-two");

  assert.deepEqual(auth.names(), ["ci-bot_2.prod", "9lives"]);
});

test("reading a bad KHAN_API_KEYS from the environment fails instead of turning auth off", () => {
  assert.throws(() => ApiKeyAuth.fromEnv({ KHAN_API_KEYS: "oops" }), AuthConfigError);
});

test("the Bearer token is read from the Authorization header", () => {
  assert.equal(bearerToken("Bearer secret123"), "secret123");
  assert.equal(bearerToken("bearer secret123"), "secret123", "the scheme is case-insensitive");
  assert.equal(bearerToken("BEARER   secret123  "), "secret123");
  assert.equal(bearerToken("Bearer a:b:c"), "a:b:c");

  for (const header of [undefined, "", "Bearer", "Bearer ", "Basic secret123", "secret123", "Bearer two words", "Bearersecret123", "Token secret123"]) {
    assert.equal(bearerToken(header), undefined, JSON.stringify(header));
  }
});


test("explicit roles use an unambiguous syntax and every legacy colon-containing key keeps its exact meaning", () => {
  const auth = ApiKeyAuth.parse("owner@admin:owner-secret,worker@operator:worker-secret,reporter@reader:reader-secret,legacy:secret:with:colons");
  assert.deepEqual(auth.authenticate("owner-secret"), { name: "owner", role: "admin" });
  assert.deepEqual(auth.authenticate("worker-secret"), { name: "worker", role: "operator" });
  assert.deepEqual(auth.authenticate("reader-secret"), { name: "reporter", role: "reader" });
  assert.deepEqual(auth.authenticate("secret:with:colons"), { name: "legacy", role: "admin" });

  const legacyRolePrefixed = ApiKeyAuth.parse("svc:admin:legacy-admin,job:operator:legacy-operator,report:reader:legacy-reader");
  assert.deepEqual(legacyRolePrefixed.authenticate("admin:legacy-admin"), { name: "svc", role: "admin" });
  assert.deepEqual(legacyRolePrefixed.authenticate("operator:legacy-operator"), { name: "job", role: "admin" });
  assert.deepEqual(legacyRolePrefixed.authenticate("reader:legacy-reader"), { name: "report", role: "admin" });
  assert.equal(legacyRolePrefixed.authenticate("legacy-admin"), null);
  assert.throws(() => ApiKeyAuth.parse("worker@superuser:key"), AuthConfigError, "unknown explicit roles fail closed");
});

test("role policy separates read-only, operator, and admin actions", async () => {
  const { roleAllows } = await import("../../services/auth/src/index");
  assert.equal(roleAllows("reader", "GET", "/v1/audit"), true);
  assert.equal(roleAllows("reader", "POST", "/v1/tasks"), false);
  assert.equal(roleAllows("operator", "POST", "/v1/tasks"), true);
  assert.equal(roleAllows("operator", "POST", "/v1/tasks/task_1/cancel"), false);
  assert.equal(roleAllows("operator", "POST", "/v1/tasks/task_1/approve"), false);
  assert.equal(roleAllows("operator", "POST", "/v1/settings"), false);
  assert.equal(roleAllows("operator", "POST", "/v1/voice"), false, "voice intents are admin-only because the body can request approval");
  assert.equal(roleAllows("admin", "DELETE", "/v1/mindclone/clone_1"), true);
});
