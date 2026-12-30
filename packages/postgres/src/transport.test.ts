import assert from 'node:assert/strict';
import { test } from 'node:test';

import { prepareConnection } from './transport.ts';

const SENTINEL = 'SENTINEL_SECRET_9f3a';

function assertRefused(connection: string, env: NodeJS.ProcessEnv = {}): Error {
  let thrown: unknown;
  try {
    prepareConnection(connection, env);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, 'expected prepareConnection to throw an Error');
  assert.ok(
    thrown.message.startsWith('connection string: '),
    `expected a redacted message, got: ${thrown.message}`,
  );
  assert.equal(thrown.cause, undefined, 'errors must not carry a cause');
  return thrown;
}

function assertRefusedRedacted(connection: string, env: NodeJS.ProcessEnv = {}): Error {
  const error = assertRefused(connection, env);
  assert.ok(
    !error.message.includes(SENTINEL),
    `error message must not echo the secret: ${error.message}`,
  );
  assert.ok(!JSON.stringify(error).includes(SENTINEL), 'serialized error must not echo the secret');
  return error;
}

// ---------------------------------------------------------------------------------------------
// URI: password extraction and stripping
// ---------------------------------------------------------------------------------------------

test('URI userinfo password is stripped and transported via PGPASSWORD', () => {
  const baseEnv: NodeJS.ProcessEnv = { PATH: '/x' };
  const prepared = prepareConnection(
    'postgresql://user:secret@host:5432/db?sslmode=require',
    baseEnv,
  );

  assert.equal(prepared.connection, 'postgresql://user@host:5432/db?sslmode=require');
  assert.deepEqual(prepared.env, { PATH: '/x', PGPASSWORD: 'secret' });
  assert.notEqual(prepared.env, baseEnv);
  assert.deepEqual(baseEnv, { PATH: '/x' }, 'baseEnv is never mutated');
});

test('URI postgres:// scheme is recognized', () => {
  const prepared = prepareConnection('postgres://user:secret@host/db', {});

  assert.equal(prepared.connection, 'postgres://user@host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
});

test('URI percent-encoded userinfo password decodes round-trip for PGPASSWORD', () => {
  const prepared = prepareConnection('postgresql://user:p%40ss%3A%2F%20%25+caf%C3%A9@host/db', {});

  assert.equal(prepared.connection, 'postgresql://user@host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'p@ss:/ %+café' });
});

test('URI raw unicode and literal plus in userinfo password are preserved in PGPASSWORD', () => {
  const prepared = prepareConnection('postgresql://user:sécrét+1@host/db', {});

  assert.equal(prepared.connection, 'postgresql://user@host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'sécrét+1' });
});

test('URI non-password encoded components stay byte-identical', () => {
  const prepared = prepareConnection(
    'postgresql://us%65r:secret@ho%73t:5432/d%62?sslmode=require&application_name=a%26b&options=-c%20x%3Dy',
    {},
  );

  assert.equal(
    prepared.connection,
    'postgresql://us%65r@ho%73t:5432/d%62?sslmode=require&application_name=a%26b&options=-c%20x%3Dy',
  );
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
});

test('URI query password parameter is stripped and other parameters preserve order', () => {
  const prepared = prepareConnection(
    'postgresql://host/db?sslmode=require&password=secret&application_name=app',
    {},
  );

  assert.equal(prepared.connection, 'postgresql://host/db?sslmode=require&application_name=app');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
});

test('URI sole query password parameter drops the empty query marker', () => {
  const prepared = prepareConnection('postgresql://host/db?password=secret', {});

  assert.equal(prepared.connection, 'postgresql://host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
});

test('URI empty query marker is preserved when a userinfo password is stripped', () => {
  const prepared = prepareConnection('postgresql://user:secret@host/db?', {});

  assert.equal(prepared.connection, 'postgresql://user@host/db?');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
});

test('URI percent-encoded password query key (%70assword) is detected and stripped', () => {
  const prepared = prepareConnection('postgresql://host/db?%70assword=secret&sslmode=require', {});

  assert.equal(prepared.connection, 'postgresql://host/db?sslmode=require');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
});

test('URI duplicate query passwords are last-wins and every occurrence is removed', () => {
  const prepared = prepareConnection('postgresql://host/db?password=first&password=second', {});

  assert.equal(prepared.connection, 'postgresql://host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'second' });

  const three = prepareConnection(
    'postgresql://host/db?password=one&password=two&password=three',
    {},
  );
  assert.equal(three.connection, 'postgresql://host/db');
  assert.deepEqual(three.env, { PGPASSWORD: 'three' });
});

test('URI earlier empty password does not block a later non-empty password', () => {
  const prepared = prepareConnection(
    'postgresql://host/db?password=&password=secret&sslmode=require',
    {},
  );

  assert.equal(prepared.connection, 'postgresql://host/db?sslmode=require');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
  assert.ok(!prepared.connection.includes('password='));
});

test('URI later empty password overrides an earlier secret: secret stripped, last empty kept', () => {
  const prepared = prepareConnection(
    'postgresql://host/db?password=secret&password=&sslmode=require',
    {},
  );

  assert.equal(prepared.connection, 'postgresql://host/db?password=&sslmode=require');
  assert.ok(!prepared.connection.includes('secret'));
  assert.deepEqual(prepared.env, {});
});

test('URI duplicate empties around a secret keep only the last empty parameter raw', () => {
  const prepared = prepareConnection(
    'postgresql://host/db?password=&password=secret&password=',
    {},
  );

  assert.equal(prepared.connection, 'postgresql://host/db?password=');
  assert.ok(!prepared.connection.includes('secret'));
  assert.deepEqual(prepared.env, {});
});

test('URI query password overrides userinfo password and strips both', () => {
  const prepared = prepareConnection(
    'postgresql://user:userpass@host/db?password=querypass&sslmode=require',
    {},
  );

  assert.equal(prepared.connection, 'postgresql://user@host/db?sslmode=require');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'querypass' });
});

test('URI userinfo secret overridden by later empty query password is stripped, empty kept', () => {
  const baseEnv: NodeJS.ProcessEnv = { PATH: '/x', PGPASSWORD: 'inherited' };
  const prepared = prepareConnection(
    'postgresql://user:userpass@host/db?password=&sslmode=require',
    baseEnv,
  );

  assert.equal(prepared.connection, 'postgresql://user@host/db?password=&sslmode=require');
  assert.ok(!prepared.connection.includes('userpass'));
  assert.deepEqual(prepared.env, baseEnv);
  assert.notEqual(prepared.env, baseEnv);
});

test('URI empty userinfo password is removed when a later query password is effective', () => {
  const prepared = prepareConnection('postgresql://user:@host/db?password=querypass', {});

  assert.equal(prepared.connection, 'postgresql://user@host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'querypass' });
});

test('URI empty user with userinfo password drops userinfo and @', () => {
  const prepared = prepareConnection('postgresql://:secret@host/db', {});

  assert.equal(prepared.connection, 'postgresql://host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
});

test('URI empty user with userinfo password and later empty query password drops @', () => {
  const prepared = prepareConnection('postgresql://:secret@host/db?password=', {});

  assert.equal(prepared.connection, 'postgresql://host/db?password=');
  assert.ok(!prepared.connection.includes('secret'));
  assert.deepEqual(prepared.env, {});
});

test('URI colon inside the userinfo password is part of the password', () => {
  const prepared = prepareConnection('postgresql://user:p:a@host/db', {});

  assert.equal(prepared.connection, 'postgresql://user@host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'p:a' });
});

test('URI userinfo lookahead treats ? as password data and strips it', () => {
  const withoutQuery = prepareConnection('postgresql://user:p?x=1@host/db', {});
  assert.equal(withoutQuery.connection, 'postgresql://user@host/db');
  assert.deepEqual(withoutQuery.env, { PGPASSWORD: 'p?x=1' });

  const withQuery = prepareConnection('postgresql://user:p?x=1@host/db?sslmode=require', {});
  assert.equal(withQuery.connection, 'postgresql://user@host/db?sslmode=require');
  assert.deepEqual(withQuery.env, { PGPASSWORD: 'p?x=1' });
});

test('URI pathless query with raw @ follows libpq userinfo lookahead and stays unchanged', () => {
  const connection = 'postgresql://host?options=a@b';
  const prepared = prepareConnection(connection, { PATH: '/x' });

  // The @ precedes any /, so libpq treats `host?options=a` as userinfo and `b` as host. There is
  // no password, so the input is returned byte-identical.
  assert.equal(prepared.connection, connection);
  assert.deepEqual(prepared.env, { PATH: '/x' });
});

test('URI raw @ in a query after a slash is ordinary data and preserved', () => {
  const connection = 'postgresql://host/db?application_name=a@b&options=-c%20x%3Dy';
  const prepared = prepareConnection(connection, {});

  assert.equal(prepared.connection, connection);
  assert.deepEqual(prepared.env, {});
});

test('URI explicit empty password shapes are preserved unchanged when no non-empty occurrence', () => {
  const cases = [
    'postgresql://user:@host/db',
    'postgresql://user:@host/db?sslmode=require',
    'postgresql://host/db?password=',
    'postgresql://host/db?password=&sslmode=require',
    'postgresql://user:@host/db?password=',
  ];
  for (const connection of cases) {
    const baseEnv: NodeJS.ProcessEnv = { PATH: '/x', PGPASSWORD: 'inherited' };
    const prepared = prepareConnection(connection, baseEnv);
    assert.equal(prepared.connection, connection);
    assert.deepEqual(prepared.env, baseEnv);
    assert.notEqual(prepared.env, baseEnv);
  }
});

// ---------------------------------------------------------------------------------------------
// URI: strict validation and refusals
// ---------------------------------------------------------------------------------------------

test('URI raw ASCII whitespace anywhere is refused without echoing the secret', () => {
  const whitespace = [' ', '\t', '\n', '\v', '\f', '\r'];
  for (const ws of whitespace) {
    assertRefusedRedacted(`postgresql://user:${SENTINEL}${ws}x@host/db`);
    assertRefusedRedacted(`postgresql://user:${SENTINEL}@ho${ws}st/db`);
    assertRefusedRedacted(`postgresql://user:${SENTINEL}@host/d${ws}b`);
    assertRefusedRedacted(`postgresql://user:${SENTINEL}@host/db?password${ws}=${SENTINEL}`);
    assertRefusedRedacted(`postgresql://user:${SENTINEL}@host/db?sslmode=require${ws}`);
  }
  const prepared = prepareConnection('postgresql://user:p%20q@host/db', {});
  assert.equal(prepared.connection, 'postgresql://user@host/db');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'p q' });
});

test('URI strict query syntax errors are refused', () => {
  const malformed = [
    'postgresql://host/db?options=a=b',
    `postgresql://host/db?options=a=${SENTINEL}=b`,
    'postgresql://host/db?sslmode',
    'postgresql://host/db?sslmode=require&',
    `postgresql://host/db?password=${SENTINEL}&`,
    `postgresql://host/db?sslmode=require&&password=${SENTINEL}`,
    `postgresql://host/db?&sslmode=require&password=${SENTINEL}`,
    'postgresql://host/db?=x',
    `postgresql://host/db?=x&password=${SENTINEL}`,
  ];
  for (const connection of malformed) assertRefusedRedacted(connection);
});

test('URI invalid percent-encoding, %00, and invalid UTF-8 are refused on every component', () => {
  const badValues = ['%ZZ', '%0', '%', '%00', '%FF'];
  const builders: Array<(bad: string) => string> = [
    (bad) => `postgresql://us${bad}zz@host/db`,
    (bad) => `postgresql://user:sec${bad}zz@host/db`,
    (bad) => `postgresql://ho${bad}zz/db`,
    (bad) => `postgresql://host:54${bad}zz/db`,
    (bad) => `postgresql://host/db${bad}zz`,
    (bad) => `postgresql://host/db?ss${bad}zz=x`,
    (bad) => `postgresql://host/db?sslmode=req${bad}zz`,
  ];
  for (const bad of badValues) {
    for (const build of builders) assertRefusedRedacted(build(bad));
  }
  // Invalid UTF-8 sequence (continuation byte without lead) on password and query value.
  assertRefusedRedacted('postgresql://user:%C3%28@host/db');
  assertRefusedRedacted('postgresql://host/db?options=%C3%28');
});

test('URI Password case variants and percent-encoded uppercase key are refused', () => {
  const refused = [
    `postgresql://user:${SENTINEL}@host/db?Password=other`,
    `postgresql://host/db?Password=${SENTINEL}`,
    `postgresql://host/db?%50assword=${SENTINEL}`,
    `postgresql://host/db?PASSWORD=${SENTINEL}`,
    `postgresql://host/db?%50%41%53%53%57%4F%52%44=${SENTINEL}`,
  ];
  for (const connection of refused) assertRefusedRedacted(connection);
});

test('URI sslpassword exact and case/percent variants are refused with the named reason', () => {
  const refused = [
    `postgresql://host/db?sslpassword=${SENTINEL}`,
    `postgresql://host/db?%73slpassword=${SENTINEL}`,
    `postgresql://host/db?SslPassword=${SENTINEL}`,
    `postgresql://host/db?SSLPASSWORD=${SENTINEL}`,
    'postgresql://host/db?sslpassword=',
  ];
  for (const connection of refused) {
    const error = assertRefusedRedacted(connection);
    assert.match(error.message, /password field cannot be transported safely/);
  }
});

test('URI NUL byte in raw input is refused without echoing the secret', () => {
  assertRefusedRedacted(`postgresql://user:${SENTINEL}\0@host/db`);
  assertRefusedRedacted(`postgresql://host/db?sslmode=require\0`);
});

// ---------------------------------------------------------------------------------------------
// URI: address shapes and preserved keywords (password-free)
// ---------------------------------------------------------------------------------------------

test('URI IPv6, multi-host list, socket path, and encoded socket host parse and strip', () => {
  const ipv6 = prepareConnection('postgresql://user:secret@[::1]:5432/db', {});
  assert.equal(ipv6.connection, 'postgresql://user@[::1]:5432/db');
  assert.deepEqual(ipv6.env, { PGPASSWORD: 'secret' });

  const multiHost = prepareConnection('postgresql://user:secret@host1:5432,host2:5433/db', {});
  assert.equal(multiHost.connection, 'postgresql://user@host1:5432,host2:5433/db');
  assert.deepEqual(multiHost.env, { PGPASSWORD: 'secret' });

  const socketQuery = 'postgresql:///db?host=/tmp/pgsock&port=5432';
  const socketPrepared = prepareConnection(socketQuery, { PGPASSWORD: 'inherited' });
  assert.equal(socketPrepared.connection, socketQuery);
  assert.deepEqual(socketPrepared.env, { PGPASSWORD: 'inherited' });

  const socketWithPassword = prepareConnection(
    'postgresql:///db?host=/tmp/pgsock&port=5432&password=secret',
    {},
  );
  assert.equal(socketWithPassword.connection, 'postgresql:///db?host=/tmp/pgsock&port=5432');
  assert.deepEqual(socketWithPassword.env, { PGPASSWORD: 'secret' });

  const encodedSocket = 'postgresql://%2Ftmp%2Fsock/db';
  const encodedPrepared = prepareConnection(encodedSocket, {});
  assert.equal(encodedPrepared.connection, encodedSocket);
  assert.deepEqual(encodedPrepared.env, {});
});

test('URI password-free strings are byte-identical and env is a copy of baseEnv', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: '/x',
    PGPASSWORD: 'inherited',
    PGPASSFILE: '/p/pgpass',
    PGSERVICE: 'svc',
    PGSERVICEFILE: '/p/pg_service.conf',
    ARBITRARY: 'value',
  };
  const snapshot = { ...baseEnv };
  const connection =
    'postgresql://user@host:5432/db?sslmode=require&application_name=a%26b&options=-c%20x%3Dy&service=svc&passfile=%2Ftmp%2Fp';
  const prepared = prepareConnection(connection, baseEnv);

  assert.equal(prepared.connection, connection);
  assert.deepEqual(prepared.env, snapshot);
  assert.notEqual(prepared.env, baseEnv);
  assert.deepEqual(baseEnv, snapshot);
});

test('URI empty database path and empty query marker are accepted', () => {
  for (const connection of ['postgresql://host', 'postgresql://host?', 'postgresql:///']) {
    const prepared = prepareConnection(connection, {});
    assert.equal(prepared.connection, connection);
    assert.deepEqual(prepared.env, {});
  }
});

// ---------------------------------------------------------------------------------------------
// URI: service conflicts and allowed credential transports
// ---------------------------------------------------------------------------------------------

test('URI effective password plus service is refused in both duplicate orders', () => {
  const refused = [
    'postgresql://host/db?password=secret&service=svc',
    'postgresql://host/db?service=svc&password=secret',
    'postgresql://host/db?password=secret&password=other&service=svc',
    'postgresql://user:secret@host/db?service=svc',
    'postgresql://user:secret@host/db?service=',
    'postgresql://host/db?%73ervice=svc&password=secret',
    'postgresql://host/db?service=&password=secret',
    'postgresql://host/db?password=&password=secret&service=svc',
  ];
  for (const connection of refused) {
    const error = assertRefusedRedacted(connection.replaceAll('secret', SENTINEL));
    assert.match(error.message, /cannot be combined with a service/);
  }
});

test('URI effective password plus inherited PGSERVICE key is refused, case-insensitively', () => {
  const envs: NodeJS.ProcessEnv[] = [
    { PGSERVICE: 'svc' },
    { PGSERVICE: '' },
    { PgService: 'svc' },
    { pgservice: 'svc' },
  ];
  for (const env of envs) {
    const error = assertRefusedRedacted('postgresql://host/db?password=secret', env);
    assert.match(error.message, /cannot be combined with a service/);
    assertRefusedRedacted('postgresql://user:secret@host/db', env);
  }
});

test('URI explicit service key suppresses env fallback but still conflicts with a password', () => {
  const error = assertRefusedRedacted('postgresql://host/db?password=secret&service=svc', {
    PGSERVICE: 'envsvc',
  });
  assert.match(error.message, /cannot be combined with a service/);
});

test('URI earlier non-empty password overridden by later empty one is not a service conflict', () => {
  const prepared = prepareConnection('postgresql://user:secret@host/db?password=&service=svc', {});
  assert.equal(prepared.connection, 'postgresql://user@host/db?password=&service=svc');
  assert.ok(!prepared.connection.includes('secret'));
  assert.deepEqual(prepared.env, {});

  const bothOrders = prepareConnection(
    'postgresql://host/db?service=svc&password=&password=secret&password=',
    {},
  );
  assert.equal(bothOrders.connection, 'postgresql://host/db?service=svc&password=');
  assert.deepEqual(bothOrders.env, {});

  const conninfo = prepareConnection("password=secret password='' service=svc", {});
  assert.equal(conninfo.connection, "password='' service=svc");
  assert.deepEqual(conninfo.env, {});
});

test('URI password-free service forms and explicit-empty password with service are untouched', () => {
  const cases = ['postgresql://host/db?service=svc', 'postgresql://host/db?%73ervice=svc'];
  for (const connection of cases) {
    const baseEnv: NodeJS.ProcessEnv = { PGSERVICE: 'envsvc' };
    const prepared = prepareConnection(connection, baseEnv);
    assert.equal(prepared.connection, connection);
    assert.deepEqual(prepared.env, baseEnv);
    assert.notEqual(prepared.env, baseEnv);
  }
  const emptyWithService = 'postgresql://host/db?password=&service=svc';
  const prepared = prepareConnection(emptyWithService, { PGSERVICE: 'envsvc' });
  assert.equal(prepared.connection, emptyWithService);
  assert.deepEqual(prepared.env, { PGSERVICE: 'envsvc' });
});

test('URI password with passfile or PGPASSFILE is allowed and passfile is preserved', () => {
  const prepared = prepareConnection(
    'postgresql://host/db?passfile=%2Ftmp%2Fpgpass&password=secret&sslmode=require',
    { PGPASSFILE: '/env/pgpass' },
  );
  assert.equal(
    prepared.connection,
    'postgresql://host/db?passfile=%2Ftmp%2Fpgpass&sslmode=require',
  );
  assert.deepEqual(prepared.env, {
    PGPASSFILE: '/env/pgpass',
    PGPASSWORD: 'secret',
  });
});

test('URI inline password overrides inherited PGPASSWORD and removes every case variant', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: '/x',
    PGPASSWORD: 'inherited',
    PgPassword: 'legacy',
    pgpassword: 'lower',
    PGPASSFILE: '/p',
    PGSERVICEFILE: '/sf',
  };
  const snapshot = { ...baseEnv };
  const prepared = prepareConnection('postgresql://user:secret@host/db', baseEnv);

  assert.deepEqual(prepared.env, {
    PATH: '/x',
    PGPASSFILE: '/p',
    PGSERVICEFILE: '/sf',
    PGPASSWORD: 'secret',
  });
  assert.equal(
    Object.keys(prepared.env).filter((key) => key.toUpperCase() === 'PGPASSWORD').length,
    1,
  );
  assert.deepEqual(baseEnv, snapshot);
  assert.notEqual(prepared.env, baseEnv);
});

test('URI inline query password adds canonical PGPASSWORD when baseEnv has none', () => {
  const prepared = prepareConnection('postgresql://host/db?password=secret', { PATH: '/x' });

  assert.equal(prepared.connection, 'postgresql://host/db');
  assert.deepEqual(prepared.env, { PATH: '/x', PGPASSWORD: 'secret' });
});

test('default baseEnv is process.env and is not mutated', () => {
  const snapshotKeys = Object.keys(process.env);
  const prepared = prepareConnection('postgresql://host/db?password=secret');

  assert.equal(prepared.connection, 'postgresql://host/db');
  assert.equal(prepared.env.PGPASSWORD, 'secret');
  assert.notEqual(prepared.env, process.env);
  assert.deepEqual(Object.keys(process.env), snapshotKeys);
});

// ---------------------------------------------------------------------------------------------
// Keyword/value conninfo: extraction, sanitization, and validation
// ---------------------------------------------------------------------------------------------

test('conninfo unquoted password is removed and other tokens are preserved', () => {
  const prepared = prepareConnection('host=localhost password=secret port=5432 dbname=db', {
    PATH: '/x',
  });

  assert.equal(prepared.connection, 'host=localhost port=5432 dbname=db');
  assert.deepEqual(prepared.env, { PATH: '/x', PGPASSWORD: 'secret' });
});

test('conninfo quoted passwords with spaces are decoded and removed', () => {
  const prepared = prepareConnection(
    "host=h password='secret with spaces' port=5 application_name='my app'",
    {},
  );

  assert.equal(prepared.connection, "host=h port=5 application_name='my app'");
  assert.deepEqual(prepared.env, { PGPASSWORD: 'secret with spaces' });
});

test('conninfo unquoted escaped passwords decode per libpq rules', () => {
  const escapedSpace = prepareConnection('password=sec\\ ret host=h', {});
  assert.equal(escapedSpace.connection, 'host=h');
  assert.deepEqual(escapedSpace.env, { PGPASSWORD: 'sec ret' });

  const escapedQuote = prepareConnection("password=sec\\'ret host=h", {});
  assert.equal(escapedQuote.connection, 'host=h');
  assert.deepEqual(escapedQuote.env, { PGPASSWORD: "sec'ret" });

  const escapedBackslash = prepareConnection('password=sec\\\\ret host=h', {});
  assert.equal(escapedBackslash.connection, 'host=h');
  assert.deepEqual(escapedBackslash.env, { PGPASSWORD: 'sec\\ret' });

  const equalsAndHash = prepareConnection('host=h password=a=b#c', {});
  assert.equal(equalsAndHash.connection, 'host=h');
  assert.deepEqual(equalsAndHash.env, { PGPASSWORD: 'a=b#c' });

  const escapedEquals = prepareConnection('host=h password=a\\=b', {});
  assert.equal(escapedEquals.connection, 'host=h');
  assert.deepEqual(escapedEquals.env, { PGPASSWORD: 'a=b' });
});

test('conninfo quoted escaped passwords and embedded newlines decode per libpq rules', () => {
  const prepared = prepareConnection("host=h password='it\\'s \\\\ ok' port=5", {});
  assert.equal(prepared.connection, 'host=h port=5');
  assert.deepEqual(prepared.env, { PGPASSWORD: "it's \\ ok" });

  const newline = prepareConnection("host=h password='line1\nline2' port=5", {});
  assert.equal(newline.connection, 'host=h port=5');
  assert.deepEqual(newline.env, { PGPASSWORD: 'line1\nline2' });

  const escapedNewline = prepareConnection('host=h password=a\\\nb port=5', {});
  assert.equal(escapedNewline.connection, 'host=h port=5');
  assert.deepEqual(escapedNewline.env, { PGPASSWORD: 'a\nb' });
});

test('conninfo unicode passwords pass through as JS strings', () => {
  const raw = prepareConnection('host=h password=sécrét port=5', {});
  assert.equal(raw.connection, 'host=h port=5');
  assert.deepEqual(raw.env, { PGPASSWORD: 'sécrét' });

  const quoted = prepareConnection("host=h password='sécrét' port=5", {});
  assert.equal(quoted.connection, 'host=h port=5');
  assert.deepEqual(quoted.env, { PGPASSWORD: 'sécrét' });
});

test('conninfo percent signs are literal (no percent decoding)', () => {
  const prepared = prepareConnection('host=h password=p%40ss port=5', {});

  assert.equal(prepared.connection, 'host=h port=5');
  assert.deepEqual(prepared.env, { PGPASSWORD: 'p%40ss' });
});

test('conninfo tokenizer treats exactly the C ASCII whitespace set as whitespace', () => {
  for (const ws of [' ', '\t', '\n', '\v', '\f', '\r']) {
    const prepared = prepareConnection(`host=h${ws}password=secret${ws}port=5432`, {});
    assert.equal(prepared.connection, 'host=h port=5432');
    assert.deepEqual(prepared.env, { PGPASSWORD: 'secret' });
  }

  const spaced = prepareConnection('host\t=\flocalhost\vpassword\n=\tsecret\rport = 5432', {});
  assert.equal(spaced.connection, 'host\t=\flocalhost port = 5432');
  assert.deepEqual(spaced.env, { PGPASSWORD: 'secret' });

  // U+00A0 is not C isspace; it stays part of the unquoted value.
  const nonBreaking = 'host=h\u00a0port=5432';
  const prepared = prepareConnection(nonBreaking, {});
  assert.equal(prepared.connection, nonBreaking);
  assert.deepEqual(prepared.env, {});
});

test('conninfo duplicate passwords are last-wins and every password token is removed', () => {
  const first = prepareConnection("host=h password='' password='secret' port=5", {});
  assert.equal(first.connection, 'host=h port=5');
  assert.deepEqual(first.env, { PGPASSWORD: 'secret' });

  const overwritten = prepareConnection("host=h password=secret password='other' port=5", {});
  assert.equal(overwritten.connection, 'host=h port=5');
  assert.deepEqual(overwritten.env, { PGPASSWORD: 'other' });
});

test('conninfo whitespace after = is skipped like libpq', () => {
  const spaced = prepareConnection('password= secret host=h', {});
  assert.equal(spaced.connection, 'host=h');
  assert.deepEqual(spaced.env, { PGPASSWORD: 'secret' });

  // Whitespace is skipped after `=`, so an unquoted empty value only exists at end of input (or
  // before only trailing whitespace); `password=` before another token consumes that token text
  // as its unquoted value, exactly as libpq does.
  const consumesNext = prepareConnection('host=h password= service=svc', {});
  assert.equal(consumesNext.connection, 'host=h');
  assert.deepEqual(consumesNext.env, { PGPASSWORD: 'service=svc' });

  const quotedLooking = prepareConnection("password= password='secret'", {});
  assert.equal(quotedLooking.connection, '');
  assert.deepEqual(quotedLooking.env, { PGPASSWORD: "password='secret'" });
});

test('conninfo later empty password overrides secret: secret removed, last empty token kept', () => {
  const prepared = prepareConnection("host=h password=secret password='' port=5", {});
  assert.equal(prepared.connection, "host=h password='' port=5");
  assert.ok(!prepared.connection.includes('secret'));
  assert.deepEqual(prepared.env, {});

  const unquoted = prepareConnection('host=h password=secret password=', {});
  assert.equal(unquoted.connection, 'host=h password=');
  assert.deepEqual(unquoted.env, {});

  const three = prepareConnection('password=one password=two password=', {});
  assert.equal(three.connection, 'password=');
  assert.deepEqual(three.env, {});
});

test('conninfo explicit empty password occurrences alone are preserved byte-identical', () => {
  for (const connection of [
    'password=',
    "password=''",
    "host=h password=''  port=5",
    "password='' password=''",
  ]) {
    const baseEnv: NodeJS.ProcessEnv = { PATH: '/x', PGPASSWORD: 'inherited' };
    const prepared = prepareConnection(connection, baseEnv);
    assert.equal(prepared.connection, connection);
    assert.deepEqual(prepared.env, baseEnv);
    assert.notEqual(prepared.env, baseEnv);
  }
});

test('conninfo password with passfile is allowed and passfile is preserved', () => {
  const prepared = prepareConnection('host=h passfile=/tmp/p password=secret port=5', {
    PGPASSFILE: '/env/p',
  });

  assert.equal(prepared.connection, 'host=h passfile=/tmp/p port=5');
  assert.deepEqual(prepared.env, { PGPASSFILE: '/env/p', PGPASSWORD: 'secret' });
});

test('conninfo Password case variants and sslpassword are refused redacted', () => {
  const refused = [
    `host=h Password=${SENTINEL}`,
    `host=h PASSWORD=${SENTINEL}`,
    `Password=${SENTINEL}`,
    `host=h sslpassword=${SENTINEL}`,
    `host=h SslPassword=${SENTINEL}`,
    `host=h SSLPASSWORD=${SENTINEL}`,
    'host=h sslpassword=',
  ];
  for (const connection of refused) {
    const error = assertRefusedRedacted(connection);
    assert.ok(error.message.length > 'connection string: '.length);
  }
  const ssl = assertRefusedRedacted(`host=h sslpassword=${SENTINEL}`);
  assert.match(ssl.message, /password field cannot be transported safely/);
  const caseVariant = assertRefusedRedacted(`host=h SslPassword=${SENTINEL}`);
  assert.match(caseVariant.message, /password field cannot be transported safely/);
});

test('conninfo malformed syntax is refused redacted', () => {
  for (const connection of [
    `host localhost password=${SENTINEL}`,
    `=value password=${SENTINEL}`,
    `password='${SENTINEL}`,
    `password='${SENTINEL}\\`,
    `password=${SENTINEL}\\`,
    `host=h password=${SENTINEL}\\`,
    `host=${SENTINEL}\\`,
    `host=h password=${SENTINEL}\0x`,
    `host=h\0 password=${SENTINEL}`,
  ]) {
    assertRefusedRedacted(connection);
  }
});

test('conninfo sole password token sanitizes to an empty connection string', () => {
  const prepared = prepareConnection(`password=${SENTINEL}`, {});
  assert.equal(prepared.connection, '');
  assert.deepEqual(prepared.env, { PGPASSWORD: SENTINEL });
});

test('conninfo trailing backslash and unterminated quote are refused without echo', () => {
  for (const connection of [
    `password=${SENTINEL}\\`,
    `host=h password=${SENTINEL}\\`,
    `password='${SENTINEL}`,
    `password='${SENTINEL}\\`,
    `password='${SENTINEL}'\\`,
  ]) {
    const error = assertRefusedRedacted(connection);
    assert.ok(!error.message.includes(SENTINEL));
  }
});

test('conninfo empty or whitespace-only input is returned unchanged with env copy', () => {
  for (const connection of ['', '   ', ' \t\n\v\f\r  ']) {
    const baseEnv: NodeJS.ProcessEnv = { PATH: '/x', PGPASSWORD: 'inherited' };
    const prepared = prepareConnection(connection, baseEnv);
    assert.equal(prepared.connection, connection);
    assert.deepEqual(prepared.env, baseEnv);
    assert.notEqual(prepared.env, baseEnv);
  }
});

test('conninfo password-free string is byte-identical and env is a copy of baseEnv', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: '/x',
    PGPASSWORD: 'inherited',
    PGPASSFILE: '/p/pgpass',
    PGSERVICE: 'svc',
    PGSERVICEFILE: '/p/pg_service.conf',
    ARBITRARY: 'value',
  };
  const snapshot = { ...baseEnv };
  const connection =
    "host = localhost   port=5432 dbname='my db' application_name=a\\ b service=svc passfile='/tmp/p g'";
  const prepared = prepareConnection(connection, baseEnv);

  assert.equal(prepared.connection, connection);
  assert.deepEqual(prepared.env, snapshot);
  assert.notEqual(prepared.env, baseEnv);
  assert.deepEqual(baseEnv, snapshot);
});

test('conninfo inline password overrides inherited PGPASSWORD and removes case variants', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: '/x',
    PGPASSWORD: 'inherited',
    PgPassword: 'legacy',
    pgpassword: 'lower',
    PGPASSFILE: '/p',
    PGSERVICEFILE: '/sf',
  };
  const snapshot = { ...baseEnv };
  const prepared = prepareConnection('host=h password=secret', baseEnv);

  assert.equal(prepared.connection, 'host=h');
  assert.deepEqual(prepared.env, {
    PATH: '/x',
    PGPASSFILE: '/p',
    PGSERVICEFILE: '/sf',
    PGPASSWORD: 'secret',
  });
  assert.deepEqual(baseEnv, snapshot);
  assert.notEqual(prepared.env, baseEnv);
});

test('conninfo service conflict matrix refuses effective non-empty password with service', () => {
  const refused = [
    'service=svc password=secret',
    'password=secret service=svc',
    "service='' password=secret",
    "password='' service=svc password=secret",
    "password='' password='secret' service=svc",
  ];
  for (const connection of refused) {
    const error = assertRefusedRedacted(connection.replaceAll('secret', SENTINEL));
    assert.match(error.message, /cannot be combined with a service/);
  }
  for (const env of [{ PGSERVICE: 'svc' }, { PGSERVICE: '' }, { PgService: 'svc' }]) {
    const error = assertRefusedRedacted('host=h password=secret', env);
    assert.match(error.message, /cannot be combined with a service/);
  }
});

test('conninfo password-free or explicit-empty with service is preserved unchanged', () => {
  for (const connection of [
    'host=h service=svc',
    'host=h service=',
    'host=h passfile=/tmp/p service=svc',
    "host=h password='' service=svc",
    "host=h password='' password='' service=svc",
  ]) {
    const baseEnv: NodeJS.ProcessEnv = { PGSERVICE: 'envsvc' };
    const prepared = prepareConnection(connection, baseEnv);
    assert.equal(prepared.connection, connection);
    assert.deepEqual(prepared.env, baseEnv);
    assert.notEqual(prepared.env, baseEnv);
  }
  const overridden = prepareConnection("password=secret password='' service=svc", {
    PGSERVICE: 'envsvc',
  });
  assert.equal(overridden.connection, "password='' service=svc");
  assert.ok(!overridden.connection.includes('secret'));
  assert.deepEqual(overridden.env, { PGSERVICE: 'envsvc' });
});

test('conninfo explicit service key conflicts even when env has no PGSERVICE', () => {
  const error = assertRefusedRedacted('passfile=/tmp/p password=secret service=svc');
  assert.match(error.message, /cannot be combined with a service/);
});
