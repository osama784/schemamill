/**
 * Credential transport for libpq connection strings.
 *
 * `prepareConnection` mirrors libpq's URI and keyword/value conninfo parsing closely enough to
 * remove every password-bearing value from the connection string before it is handed to
 * `psql`/`pg_dump` on argv, delivering an inline non-empty effective password through the child
 * `PGPASSWORD` environment variable instead (ADR 0065). Every refusal is a redacted
 * `connection string: ...` error: only a structural reason (and optionally a numeric position or
 * parameter index) is ever included, never the input or any component/value/token.
 */

export interface PreparedConnection {
  /** A password-free libpq connection string safe for `psql`/`pg_dump` argv. */
  readonly connection: string;
  /** Child environment: `baseEnv` plus `PGPASSWORD` when an inline password was removed. */
  readonly env: NodeJS.ProcessEnv;
}

const SERVICE_CONFLICT =
  'a password cannot be combined with a service; put the password in the service file or remove the service';
const SSL_PASSWORD_REFUSAL = 'a connection password field cannot be transported safely';
const PASSWORD_CASE_REFUSAL = 'password option must be lowercase';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

function fail(reason: string): never {
  throw new Error(`connection string: ${reason}`);
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\v' || ch === '\f' || ch === '\r';
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function asciiUpper(value: string): string {
  return value.replace(/[a-z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 32));
}

function hexValue(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/**
 * Decodes one URI component with libpq's rules: `%XX` with two hex digits (case-insensitive), no
 * `+` to space, `%00` forbidden, and percent-decoded bytes combined with the UTF-8 bytes of raw
 * characters must form valid UTF-8. `component` is a fixed structural label, never input text.
 */
function decodePercentComponent(raw: string, component: string): string {
  const bytes: number[] = [];
  let index = 0;
  while (index < raw.length) {
    const ch = raw.charAt(index);
    if (ch === '%') {
      if (index + 2 >= raw.length) fail(`invalid percent-encoding in ${component}`);
      const hi = hexValue(raw.charAt(index + 1));
      const lo = hexValue(raw.charAt(index + 2));
      if (hi < 0 || lo < 0) fail(`invalid percent-encoding in ${component}`);
      const byte = hi * 16 + lo;
      if (byte === 0) fail(`NUL byte in ${component}`);
      bytes.push(byte);
      index += 3;
      continue;
    }
    const codePoint = raw.codePointAt(index);
    if (codePoint === undefined) break;
    if (codePoint === 0) fail(`NUL byte in ${component}`);
    const char = String.fromCodePoint(codePoint);
    for (const byte of utf8Encoder.encode(char)) bytes.push(byte);
    index += char.length;
  }
  try {
    return utf8Decoder.decode(new Uint8Array(bytes));
  } catch {
    return fail(`invalid UTF-8 in ${component}`);
  }
}

type PasswordKeyKind = 'password' | 'other' | 'sslpassword' | 'case-variant';

function classifyPasswordKey(key: string): PasswordKeyKind {
  if (key === 'password') return 'password';
  if (key === 'sslpassword') return 'sslpassword';
  const lower = asciiLower(key);
  if (lower === 'sslpassword') return 'sslpassword';
  if (lower === 'password') return 'case-variant';
  return 'other';
}

function copyEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...baseEnv };
}

function buildEnv(baseEnv: NodeJS.ProcessEnv, password: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (password === undefined) return env;
  for (const key of Object.keys(env)) {
    if (asciiUpper(key) === 'PGPASSWORD') delete env[key];
  }
  env.PGPASSWORD = password;
  return env;
}

function envHasService(baseEnv: NodeJS.ProcessEnv): boolean {
  return Object.keys(baseEnv).some((key) => asciiUpper(key) === 'PGSERVICE');
}

interface UriQueryParam {
  readonly raw: string;
  readonly key: string;
  readonly value: string;
}

interface UriPasswordOccurrence {
  readonly kind: 'userinfo' | 'query';
  readonly index: number;
  readonly value: string;
}

interface ParsedUri {
  readonly prefix: string;
  readonly hasUserinfo: boolean;
  readonly userinfoRaw: string;
  readonly userRaw: string;
  readonly hasUserinfoPassword: boolean;
  readonly hostspec: string;
  readonly path: string;
  readonly queryPresent: boolean;
  readonly queryRaw: string;
  readonly params: readonly UriQueryParam[];
  readonly hasExplicitService: boolean;
  readonly passwordOccurrences: readonly UriPasswordOccurrence[];
}

function parseUri(connection: string, prefix: string): ParsedUri {
  const rest = connection.slice(prefix.length);

  for (let index = 0; index < rest.length; index++) {
    if (isAsciiWhitespace(rest.charAt(index))) {
      fail('raw whitespace is not allowed in a connection URI');
    }
  }

  // libpq lookahead: the first `@` before any `/` starts the userinfo; `?` is not a stop.
  let atIndex = -1;
  for (let index = 0; index < rest.length; index++) {
    const ch = rest.charAt(index);
    if (ch === '@') {
      atIndex = index;
      break;
    }
    if (ch === '/') break;
  }

  const hasUserinfo = atIndex >= 0;
  const userinfoRaw = hasUserinfo ? rest.slice(0, atIndex) : '';
  const afterUserinfo = hasUserinfo ? rest.slice(atIndex + 1) : rest;

  let userRaw = '';
  let hasUserinfoPassword = false;
  let userinfoPassword: string | null = null;
  if (hasUserinfo) {
    const colonIndex = userinfoRaw.indexOf(':');
    if (colonIndex >= 0) {
      userRaw = userinfoRaw.slice(0, colonIndex);
      hasUserinfoPassword = true;
      const passwordRaw = userinfoRaw.slice(colonIndex + 1);
      decodePercentComponent(userRaw, 'userinfo user');
      userinfoPassword = decodePercentComponent(passwordRaw, 'userinfo password');
    } else {
      userRaw = userinfoRaw;
      decodePercentComponent(userRaw, 'userinfo user');
    }
  }

  let firstDelimiter = -1;
  for (let index = 0; index < afterUserinfo.length; index++) {
    const ch = afterUserinfo.charAt(index);
    if (ch === '/' || ch === '?') {
      firstDelimiter = index;
      break;
    }
  }

  let hostspec: string;
  let path = '';
  let queryPresent = false;
  let queryRaw = '';
  if (firstDelimiter < 0) {
    hostspec = afterUserinfo;
  } else {
    hostspec = afterUserinfo.slice(0, firstDelimiter);
    if (afterUserinfo.charAt(firstDelimiter) === '/') {
      const queryIndex = afterUserinfo.indexOf('?', firstDelimiter);
      if (queryIndex < 0) {
        path = afterUserinfo.slice(firstDelimiter);
      } else {
        path = afterUserinfo.slice(firstDelimiter, queryIndex);
        queryPresent = true;
        queryRaw = afterUserinfo.slice(queryIndex + 1);
      }
    } else {
      queryPresent = true;
      queryRaw = afterUserinfo.slice(firstDelimiter + 1);
    }
  }

  decodePercentComponent(hostspec, 'host');
  decodePercentComponent(path, 'path');

  const params: UriQueryParam[] = [];
  let hasExplicitService = false;
  if (queryPresent && queryRaw.length > 0) {
    const rawParams = queryRaw.split('&');
    let paramNumber = 0;
    for (const rawParam of rawParams) {
      paramNumber++;
      if (rawParam.length === 0) fail('empty query parameter');
      const equalsIndex = rawParam.indexOf('=');
      if (equalsIndex < 0) fail(`missing "=" in query parameter ${paramNumber}`);
      if (rawParam.indexOf('=', equalsIndex + 1) >= 0) {
        fail(`unexpected "=" in query parameter ${paramNumber}`);
      }
      const keyRaw = rawParam.slice(0, equalsIndex);
      const valueRaw = rawParam.slice(equalsIndex + 1);
      if (keyRaw.length === 0) fail(`empty query parameter key in query parameter ${paramNumber}`);
      const key = decodePercentComponent(keyRaw, `query parameter ${paramNumber} key`);
      const value = decodePercentComponent(valueRaw, `query parameter ${paramNumber} value`);
      const kind = classifyPasswordKey(key);
      if (kind === 'sslpassword') fail(SSL_PASSWORD_REFUSAL);
      if (kind === 'case-variant') fail(PASSWORD_CASE_REFUSAL);
      if (key === 'service') hasExplicitService = true;
      params.push({ raw: rawParam, key, value });
    }
  }

  const passwordOccurrences: UriPasswordOccurrence[] = [];
  if (hasUserinfoPassword && userinfoPassword !== null) {
    passwordOccurrences.push({ kind: 'userinfo', index: -1, value: userinfoPassword });
  }
  for (let index = 0; index < params.length; index++) {
    const param = params[index];
    if (param !== undefined && param.key === 'password') {
      passwordOccurrences.push({ kind: 'query', index, value: param.value });
    }
  }

  return {
    prefix,
    hasUserinfo,
    userinfoRaw,
    userRaw,
    hasUserinfoPassword,
    hostspec,
    path,
    queryPresent,
    queryRaw,
    params,
    hasExplicitService,
    passwordOccurrences,
  };
}

function rebuildSanitizedUri(parsed: ParsedUri, keptPasswordParamIndex: number | null): string {
  let userinfoOut = '';
  if (parsed.hasUserinfo) {
    if (parsed.hasUserinfoPassword) {
      // The userinfo password occurrence is always removed when sanitizing: keep `user@` only
      // when a non-empty user remains, and drop the `@` with an empty user (`:pass@host`).
      if (parsed.userRaw.length > 0) userinfoOut = `${parsed.userRaw}@`;
    } else {
      userinfoOut = `${parsed.userinfoRaw}@`;
    }
  }

  let queryOut = '';
  if (parsed.queryPresent) {
    if (parsed.queryRaw.length === 0) {
      queryOut = '?';
    } else {
      const kept: string[] = [];
      for (let index = 0; index < parsed.params.length; index++) {
        const param = parsed.params[index];
        if (param === undefined) continue;
        if (param.key !== 'password') {
          kept.push(param.raw);
        } else if (keptPasswordParamIndex === index) {
          kept.push(param.raw);
        }
      }
      if (kept.length > 0) queryOut = `?${kept.join('&')}`;
    }
  }

  return `${parsed.prefix}${userinfoOut}${parsed.hostspec}${parsed.path}${queryOut}`;
}

function prepareUri(
  connection: string,
  prefix: string,
  baseEnv: NodeJS.ProcessEnv,
): PreparedConnection {
  const parsed = parseUri(connection, prefix);
  const occurrences = parsed.passwordOccurrences;
  if (occurrences.length === 0) return { connection, env: copyEnv(baseEnv) };

  const hasNonEmpty = occurrences.some((occurrence) => occurrence.value.length > 0);
  if (!hasNonEmpty) return { connection, env: copyEnv(baseEnv) };

  const effective = occurrences[occurrences.length - 1];
  if (effective === undefined) return { connection, env: copyEnv(baseEnv) };

  if (effective.value.length > 0) {
    if (parsed.hasExplicitService || envHasService(baseEnv)) fail(SERVICE_CONFLICT);
    return {
      connection: rebuildSanitizedUri(parsed, null),
      env: buildEnv(baseEnv, effective.value),
    };
  }

  // Effective password is empty but an earlier occurrence was non-empty: strip every non-empty
  // occurrence and keep exactly the last empty query parameter raw in place.
  const keptParamIndex = effective.kind === 'query' ? effective.index : null;
  return {
    connection: rebuildSanitizedUri(parsed, keptParamIndex),
    env: copyEnv(baseEnv),
  };
}

interface ConninfoToken {
  readonly raw: string;
  readonly keyword: string;
  readonly value: string;
}

function tokenizeConninfo(input: string): ConninfoToken[] {
  const tokens: ConninfoToken[] = [];
  let index = 0;
  while (index < input.length) {
    while (index < input.length && isAsciiWhitespace(input.charAt(index))) index++;
    if (index >= input.length) break;

    const tokenStart = index;
    const keywordStart = index;
    while (index < input.length) {
      const ch = input.charAt(index);
      if (isAsciiWhitespace(ch) || ch === '=') break;
      index++;
    }
    const keyword = input.slice(keywordStart, index);
    if (keyword.length === 0) fail('empty keyword');

    while (index < input.length && isAsciiWhitespace(input.charAt(index))) index++;
    if (index >= input.length || input.charAt(index) !== '=') {
      fail('missing "=" after keyword');
    }
    index++;
    while (index < input.length && isAsciiWhitespace(input.charAt(index))) index++;

    let value: string;
    if (index < input.length && input.charAt(index) === "'") {
      index++;
      let decoded = '';
      let terminated = false;
      while (index < input.length) {
        const ch = input.charAt(index);
        if (ch === '\\') {
          index++;
          if (index >= input.length) fail('unterminated quoted value');
          decoded += input.charAt(index);
          index++;
        } else if (ch === "'") {
          index++;
          terminated = true;
          break;
        } else {
          decoded += ch;
          index++;
        }
      }
      if (!terminated) fail('unterminated quoted value');
      value = decoded;
    } else {
      let decoded = '';
      while (index < input.length && !isAsciiWhitespace(input.charAt(index))) {
        const ch = input.charAt(index);
        if (ch === '\\') {
          index++;
          if (index >= input.length) fail('trailing backslash in a value');
          decoded += input.charAt(index);
          index++;
        } else {
          decoded += ch;
          index++;
        }
      }
      value = decoded;
    }

    tokens.push({ raw: input.slice(tokenStart, index), keyword, value });
  }
  return tokens;
}

function prepareConninfo(connection: string, baseEnv: NodeJS.ProcessEnv): PreparedConnection {
  const tokens = tokenizeConninfo(connection);

  let hasExplicitService = false;
  const passwordTokenIndices: number[] = [];
  const passwordValues: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) continue;
    const kind = classifyPasswordKey(token.keyword);
    if (kind === 'sslpassword') fail(SSL_PASSWORD_REFUSAL);
    if (kind === 'case-variant') fail(PASSWORD_CASE_REFUSAL);
    if (kind === 'password') {
      passwordTokenIndices.push(index);
      passwordValues.push(token.value);
    }
    if (token.keyword === 'service') hasExplicitService = true;
  }

  if (passwordTokenIndices.length === 0) return { connection, env: copyEnv(baseEnv) };
  const hasNonEmpty = passwordValues.some((value) => value.length > 0);
  if (!hasNonEmpty) return { connection, env: copyEnv(baseEnv) };

  const lastOccurrence = passwordTokenIndices.length - 1;
  const effectiveValue = passwordValues[lastOccurrence];
  const lastPasswordTokenIndex = passwordTokenIndices[lastOccurrence];
  if (effectiveValue === undefined || lastPasswordTokenIndex === undefined) {
    return { connection, env: copyEnv(baseEnv) };
  }

  if (effectiveValue.length > 0) {
    if (hasExplicitService || envHasService(baseEnv)) fail(SERVICE_CONFLICT);
    const retained: string[] = [];
    for (const token of tokens) {
      if (token.keyword !== 'password') retained.push(token.raw);
    }
    return {
      connection: retained.join(' '),
      env: buildEnv(baseEnv, effectiveValue),
    };
  }

  // Effective password is empty but an earlier token was non-empty: remove every non-empty
  // password token and keep exactly the last empty token raw.
  const retained: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token.keyword !== 'password') {
      retained.push(token.raw);
    } else if (index === lastPasswordTokenIndex) {
      retained.push(token.raw);
    }
  }
  return { connection: retained.join(' '), env: copyEnv(baseEnv) };
}

/**
 * Parses `connection` (URI or keyword/value conninfo) and prepares it for a child spawn.
 * Throws an Error whose message starts with `connection string:` for invalid or
 * unsafe-to-transport input (before any spawn). Never mutates `baseEnv`.
 */
export function prepareConnection(
  connection: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): PreparedConnection {
  if (connection.includes('\0')) fail('NUL byte in connection string');
  if (connection.startsWith('postgresql://'))
    return prepareUri(connection, 'postgresql://', baseEnv);
  if (connection.startsWith('postgres://')) return prepareUri(connection, 'postgres://', baseEnv);
  return prepareConninfo(connection, baseEnv);
}
