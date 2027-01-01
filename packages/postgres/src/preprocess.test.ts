import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parse } from 'libpg-query';

import { preprocessDump } from './preprocess.ts';

/**
 * Tests for the dump preprocessor. Each test pins the array of statement slices (text, order,
 * start/end positions) and the diagnostics emitted for the psql-level constructs that are
 * stripped or consumed. Backslash-heavy fixtures use `String.raw` so the dump text is readable.
 */

test('splits statements on top-level semicolons only', () => {
  const dump = `SELECT ';' AS semi, "weird;name" FROM t; SELECT 'it''s; here';`;
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [`SELECT ';' AS semi, "weird;name" FROM t;`, `SELECT 'it''s; here';`],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [
      { offset: 0, line: 1, column: 1 },
      { offset: 41, line: 1, column: 42 },
    ],
  );
  assert.deepEqual(
    statements.map((statement) => statement.end),
    [
      { offset: 40, line: 1, column: 41 },
      { offset: 62, line: 1, column: 63 },
    ],
  );
  assert.deepEqual(diagnostics, []);
});

test('keeps semicolons inside dollar-quoted function bodies', () => {
  const dump = [
    `CREATE FUNCTION public.bump(value integer) RETURNS integer`,
    `    LANGUAGE plpgsql`,
    `    AS $$`,
    `BEGIN`,
    `    -- semicolons; and 'quotes' stay inside the body`,
    `    value := value + 1;`,
    `    RETURN value;`,
    `END;`,
    `$$;`,
    ``,
    `SELECT bump(1);`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [dump.slice(0, dump.indexOf('$$;') + 3), 'SELECT bump(1);'],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [
      { offset: 0, line: 1, column: 1 },
      { offset: dump.indexOf('SELECT bump(1);'), line: 11, column: 1 },
    ],
  );
  assert.deepEqual(
    statements.map((statement) => statement.end),
    [
      { offset: dump.indexOf('$$;') + 3, line: 9, column: 4 },
      { offset: dump.indexOf('SELECT bump(1);') + 15, line: 11, column: 16 },
    ],
  );
  assert.deepEqual(diagnostics, []);
});

test('keeps semicolons inside nested block comments', () => {
  const dump = `/* outer /* inner ; */ still outer ; */ SELECT 1;`;
  const { statements, diagnostics } = preprocessDump(dump);

  assert.equal(statements.length, 1);
  const [statement] = statements;
  assert.ok(statement, 'the statement is present');
  assert.equal(statement.sql, dump);
  assert.deepEqual(statement.start, { offset: 0, line: 1, column: 1 });
  assert.deepEqual(statement.end, { offset: dump.length, line: 1, column: dump.length + 1 });
  assert.deepEqual(diagnostics, []);
});

test('honors backslash escapes in escape-prefixed strings', () => {
  const eString = String.raw`SELECT E'it\'s; fine', 'plain'; SELECT 2;`;
  assert.deepEqual(
    preprocessDump(eString).statements.map((statement) => statement.sql),
    [String.raw`SELECT E'it\'s; fine', 'plain';`, 'SELECT 2;'],
  );

  const unicodeString = String.raw`SELECT U&'d\0061t; a'; SELECT 3;`;
  assert.deepEqual(
    preprocessDump(unicodeString).statements.map((statement) => statement.sql),
    [String.raw`SELECT U&'d\0061t; a';`, 'SELECT 3;'],
  );
});

test('reads escape prefixes only when they start a token', async () => {
  // `date` + a plain string: the backslash is literal and the quote after it closes the string,
  // so this is two statements, not one merged, unparseable slice.
  const dump = String.raw`SELECT date'a\'; SELECT 2;`;
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [String.raw`SELECT date'a\';`, 'SELECT 2;'],
  );
  assert.deepEqual(diagnostics, []);

  const [first] = statements;
  assert.ok(first, 'the first statement is present');
  const parsed = await parse(first.sql);
  assert.equal(parsed.stmts?.length, 1, 'the first slice parses as one statement');

  // `U&` likewise needs to start a token; `qU` is the identifier here.
  const unicodeSuffix = String.raw`SELECT qU&'a\'; SELECT 3;`;
  assert.deepEqual(
    preprocessDump(unicodeSuffix).statements.map((statement) => statement.sql),
    [String.raw`SELECT qU&'a\';`, 'SELECT 3;'],
  );
});

test('still honors backslash escapes when the prefix follows an open parenthesis', () => {
  const dump = String.raw`SELECT (E'it\'s; fine'); SELECT 2;`;
  assert.deepEqual(
    preprocessDump(dump).statements.map((statement) => statement.sql),
    [String.raw`SELECT (E'it\'s; fine');`, 'SELECT 2;'],
  );
});

test('does not treat positional parameters as dollar quotes', () => {
  const dump = `SELECT $1, $2 FROM t WHERE id = $1; SELECT 2;`;
  const { statements } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT $1, $2 FROM t WHERE id = $1;', 'SELECT 2;'],
  );

  // A scanner that treated `$1` as an open dollar-quote tag would swallow the semicolon and
  // close only at the second `$1`, merging the two statements.
  const repeats = preprocessDump('SELECT $1; SELECT $1;');
  assert.deepEqual(
    repeats.statements.map((statement) => statement.sql),
    ['SELECT $1;', 'SELECT $1;'],
  );
});

test('keeps dollar-quote delimiters out of identifier context', async () => {
  const cases: ReadonlyArray<{ readonly dump: string; readonly statements: readonly string[] }> = [
    { dump: 'SELECT x$$y; SELECT 2;', statements: ['SELECT x$$y;', 'SELECT 2;'] },
    { dump: 'SELECT a$tag$b; SELECT 2;', statements: ['SELECT a$tag$b;', 'SELECT 2;'] },
  ];

  for (const { dump, statements } of cases) {
    const result = preprocessDump(dump);
    assert.deepEqual(
      result.statements.map((statement) => statement.sql),
      statements,
      dump,
    );
    assert.deepEqual(result.diagnostics, [], dump);

    for (const statement of result.statements) {
      const parsed = await parse(statement.sql);
      assert.equal(parsed.stmts?.length, 1, `${statement.sql} parses as one statement`);
    }
    const whole = await parse(dump);
    assert.equal(whole.stmts?.length, 2, `${dump} parses as two statements`);
  }
});

test('still opens dollar quotes after a non-identifier boundary', async () => {
  const dump = 'SELECT $$s;$$; SELECT 2;';
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT $$s;$$;', 'SELECT 2;'],
  );
  assert.deepEqual(diagnostics, []);
  assert.equal((await parse(dump)).stmts?.length, 2);
});

test('still opens dollar quotes after an all-digit token', () => {
  // libpg-query lexes `1` and then one dollar-quoted token `$$x; SELECT 2;$$` (it reports
  // `syntax error at or near "$$x; SELECT 2;$$"`), so the inner semicolon stays inside the
  // dollar quote and only the final semicolon splits.
  const dump = 'SELECT 1$$x; SELECT 2;$$; SELECT 3;';
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT 1$$x; SELECT 2;$$;', 'SELECT 3;'],
  );
  assert.deepEqual(diagnostics, []);
});

test('strips psql meta-commands and keeps position accuracy', () => {
  const dump = [
    String.raw`\restrict abc123`,
    `CREATE TABLE public.users (id bigint);`,
    ``,
    String.raw`\unrestrict abc123`,
    `SELECT 1;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['CREATE TABLE public.users (id bigint);', 'SELECT 1;'],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [
      { offset: 17, line: 2, column: 1 },
      { offset: 76, line: 5, column: 1 },
    ],
  );
  assert.deepEqual(
    statements.map((statement) => statement.end),
    [
      { offset: 55, line: 2, column: 39 },
      { offset: 85, line: 5, column: 10 },
    ],
  );
  assert.deepEqual(
    diagnostics.map((diagnostic) => ({
      kind: diagnostic.kind,
      name: diagnostic.name,
      position: diagnostic.position,
    })),
    [
      {
        kind: 'psql-meta-command',
        name: String.raw`\restrict`,
        position: { offset: 0, line: 1, column: 1 },
      },
      {
        kind: 'psql-meta-command',
        name: String.raw`\unrestrict`,
        position: { offset: 57, line: 4, column: 1 },
      },
    ],
  );
});

test('strips an indented meta-command line', () => {
  const dump = String.raw`  \connect dbname` + '\nSELECT 1;';
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT 1;'],
  );
  assert.equal(diagnostics.length, 1);
  const [diagnostic] = diagnostics;
  assert.ok(diagnostic, 'the diagnostic is present');
  assert.equal(diagnostic.name, String.raw`\connect`);
  assert.deepEqual(diagnostic.position, { offset: 2, line: 1, column: 3 });
});

test('treats a leading byte-order mark as whitespace', () => {
  const dump = '\uFEFF\\restrict x\nSELECT 1;';
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT 1;'],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [{ offset: 13, line: 2, column: 1 }],
  );
  assert.equal(diagnostics.length, 1);
  const [diagnostic] = diagnostics;
  assert.ok(diagnostic, 'the diagnostic is present');
  assert.equal(diagnostic.kind, 'psql-meta-command');
  assert.equal(diagnostic.name, String.raw`\restrict`);
  assert.deepEqual(diagnostic.position, { offset: 1, line: 1, column: 2 });

  const leading = preprocessDump('\uFEFFSELECT 1;');
  assert.deepEqual(
    leading.statements.map((statement) => statement.sql),
    ['SELECT 1;'],
  );
  assert.deepEqual(leading.statements[0]?.start, { offset: 1, line: 1, column: 2 });
});

test('treats a byte-order mark as whitespace, not identifier context', () => {
  // With the BOM as whitespace, `E'…'` starts a token after it, so the backslash escape keeps the
  // semicolon inside the string.
  const prefixed = String.raw`SELECT` + '\uFEFF' + String.raw`E'it\'s; fine'; SELECT 2;`;
  assert.deepEqual(
    preprocessDump(prefixed).statements.map((statement) => statement.sql),
    [`SELECT\uFEFFE'it\\'s; fine';`, 'SELECT 2;'],
  );

  // The BOM also breaks the identifier run, so `$$` opens a dollar quote rather than continuing
  // the preceding word.
  const delimited = 'SELECT x\uFEFF$$s;$$; SELECT 2;';
  assert.deepEqual(
    preprocessDump(delimited).statements.map((statement) => statement.sql),
    ['SELECT x\uFEFF$$s;$$;', 'SELECT 2;'],
  );
});

test('consumes a COPY FROM stdin data block and resumes splitting after it', () => {
  const dump = [
    `--`,
    `-- Data for Name: users; Type: TABLE DATA; Schema: public;`,
    `--`,
    ``,
    `COPY public.users (id, name) FROM stdin;`,
    '1\talice',
    '2\tback\\slash',
    '\\\\.', // a data line containing `\\.`: a literal backslash-dot pair, not a terminator
    "4\t'quoted; semicolons'",
    '\\.', // the one and only terminator
    `SELECT count(*) FROM public.users;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT count(*) FROM public.users;'],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [{ offset: 158, line: 11, column: 1 }],
  );
  assert.deepEqual(
    statements.map((statement) => statement.end),
    [{ offset: 192, line: 11, column: 35 }],
  );
  assert.equal(diagnostics.length, 1);
  const [diagnostic] = diagnostics;
  assert.ok(diagnostic, 'the diagnostic is present');
  assert.equal(diagnostic.kind, 'copy');
  assert.equal(diagnostic.name, 'COPY public.users');
  assert.deepEqual(diagnostic.position, { offset: 66, line: 5, column: 1 });
  assert.match(diagnostic.message, /consumed 4 data lines/);
  assert.match(diagnostic.message, /terminating/);
});

test('names a quoted relation in the copy diagnostic', () => {
  const dump = 'COPY "odd name" (id) FROM stdin;\n\\.\nSELECT 1;';
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT 1;'],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [{ offset: 36, line: 3, column: 1 }],
  );
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.kind, 'copy');
  assert.equal(diagnostics[0]?.name, 'COPY "odd name"');
});

test('reports an unterminated COPY data block at end of input', () => {
  const dump = 'COPY public.users (id) FROM stdin;\n1\talice\n2\tbob\n';
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(statements, []);
  assert.equal(diagnostics.length, 1);
  const [diagnostic] = diagnostics;
  assert.ok(diagnostic, 'the diagnostic is present');
  assert.equal(diagnostic.kind, 'copy');
  assert.equal(diagnostic.name, 'COPY public.users');
  assert.deepEqual(diagnostic.position, { offset: 0, line: 1, column: 1 });
  assert.match(diagnostic.message, /unterminated/);
  assert.match(diagnostic.message, /2 data lines/);
});

test('returns nothing for empty and comment-only input', () => {
  for (const dump of ['', ';', '-- banner\n-- more\n\n/* block ; */\n', '-- banner\n;']) {
    const { statements, diagnostics } = preprocessDump(dump);
    assert.deepEqual(statements, [], `no statements for ${JSON.stringify(dump)}`);
    assert.deepEqual(diagnostics, [], `no diagnostics for ${JSON.stringify(dump)}`);
  }
});

test('tracks line and column positions across multi-line statements', () => {
  const dump = `SELECT 1;\nSELECT\n  2;\n\nSELECT 3;`;
  const { statements } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT 1;', 'SELECT\n  2;', 'SELECT 3;'],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [
      { offset: 0, line: 1, column: 1 },
      { offset: 10, line: 2, column: 1 },
      { offset: 23, line: 5, column: 1 },
    ],
  );
  assert.deepEqual(
    statements.map((statement) => statement.end),
    [
      { offset: 9, line: 1, column: 10 },
      { offset: 21, line: 3, column: 5 },
      { offset: 32, line: 5, column: 10 },
    ],
  );
  for (const statement of statements) {
    assert.equal(
      dump.slice(statement.start.offset, statement.end.offset),
      statement.sql,
      'slice text matches its source span',
    );
  }
});

test('treats CRLF as one line break and preserves slice text', () => {
  const dump = 'SELECT\r\n  1;\r\nSELECT 2;\r\n';
  const { statements } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT\r\n  1;', 'SELECT 2;'],
  );
  assert.deepEqual(
    statements.map((statement) => statement.start),
    [
      { offset: 0, line: 1, column: 1 },
      { offset: 14, line: 3, column: 1 },
    ],
  );
  assert.deepEqual(
    statements.map((statement) => statement.end),
    [
      { offset: 12, line: 2, column: 5 },
      { offset: 23, line: 3, column: 10 },
    ],
  );
});

test('emits a final statement without a semicolon', () => {
  const dump = `SELECT 1;\nSELECT 2`;
  const { statements } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['SELECT 1;', 'SELECT 2'],
  );
  assert.deepEqual(statements[1]?.start, { offset: 10, line: 2, column: 1 });
  assert.deepEqual(statements[1]?.end, { offset: 18, line: 2, column: 9 });
});

test('leaves a COPY TO stdout statement as an ordinary slice', () => {
  const dump = `COPY public.users TO stdout;\nSELECT 1;`;
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    ['COPY public.users TO stdout;', 'SELECT 1;'],
  );
  assert.deepEqual(diagnostics, []);
});

test('classifies COPY heads lexically, not textually', () => {
  const cases: ReadonlyArray<{ readonly dump: string; readonly statements: readonly string[] }> = [
    {
      // `from stdin` sits in a line comment, so the COPY is ordinary and both statements split.
      dump: `COPY t TO stdout -- from stdin\n;\nSELECT 1;`,
      statements: [`COPY t TO stdout -- from stdin\n;`, 'SELECT 1;'],
    },
    {
      // `from stdin` sits in a string literal.
      dump: `COPY t TO '/tmp/from stdin.csv';\nSELECT 1;`,
      statements: [`COPY t TO '/tmp/from stdin.csv';`, 'SELECT 1;'],
    },
    {
      // `from stdin` sits in a quoted identifier; the bare FROM targets a file.
      dump: `COPY t ("from stdin") FROM 'file';\nSELECT 1;`,
      statements: [`COPY t ("from stdin") FROM 'file';`, 'SELECT 1;'],
    },
    {
      // The query form is recognized before any keyword scan, so the inner `FROM stdin` is inert.
      dump: `COPY /* c */ (SELECT * FROM stdin) TO stdout;\nSELECT 1;`,
      statements: [`COPY /* c */ (SELECT * FROM stdin) TO stdout;`, 'SELECT 1;'],
    },
    {
      dump: `COPY t FROM 'file';\nSELECT 1;`,
      statements: [`COPY t FROM 'file';`, 'SELECT 1;'],
    },
    {
      dump: `COPY t FROM PROGRAM 'stdin';\nSELECT 1;`,
      statements: [`COPY t FROM PROGRAM 'stdin';`, 'SELECT 1;'],
    },
  ];

  for (const { dump, statements } of cases) {
    const result = preprocessDump(dump);
    assert.deepEqual(
      result.statements.map((statement) => statement.sql),
      statements,
      dump,
    );
    assert.deepEqual(result.diagnostics, [], dump);
  }
});

test('keeps multi-statement BEGIN ATOMIC function and procedure bodies in one slice', () => {
  const functionDump = [
    `CREATE FUNCTION public.multi() RETURNS integer LANGUAGE sql`,
    `BEGIN ATOMIC`,
    `  SELECT 1;`,
    `  SELECT 2;`,
    `END;`,
    `SELECT 3;`,
  ].join('\n');
  const functionResult = preprocessDump(functionDump);
  assert.deepEqual(
    functionResult.statements.map((statement) => statement.sql),
    [functionDump.slice(0, functionDump.indexOf('SELECT 3;')).trimEnd(), 'SELECT 3;'],
  );
  const tailOffset = functionDump.indexOf('SELECT 3;');
  assert.deepEqual(functionResult.statements[1], {
    sql: 'SELECT 3;',
    start: { offset: tailOffset, line: 6, column: 1 },
    end: { offset: tailOffset + 'SELECT 3;'.length, line: 6, column: 10 },
  });
  assert.deepEqual(functionResult.diagnostics, []);

  const withoutTrailingSemicolon = [
    `CREATE OR REPLACE FUNCTION public.multi() RETURNS integer LANGUAGE sql`,
    `BEGIN ATOMIC`,
    `  SELECT 1;`,
    `  SELECT 2;`,
    `END`,
  ].join('\n');
  const catalogResult = preprocessDump(withoutTrailingSemicolon);
  assert.deepEqual(
    catalogResult.statements.map((statement) => statement.sql),
    [withoutTrailingSemicolon],
  );
  assert.deepEqual(catalogResult.diagnostics, []);

  const procedureDump = [
    `CREATE PROCEDURE public.multi() LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
    `SELECT 3;`,
  ].join('\n');
  const procedureResult = preprocessDump(procedureDump);
  assert.deepEqual(
    procedureResult.statements.map((statement) => statement.sql),
    [
      `CREATE PROCEDURE public.multi() LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
      'SELECT 3;',
    ],
  );
  assert.deepEqual(procedureResult.diagnostics, []);
});

test('keeps a single-statement BEGIN ATOMIC body in one slice', () => {
  const dump = [
    `CREATE FUNCTION public.one() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; END;`,
    `SELECT 2;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [
      `CREATE FUNCTION public.one() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; END;`,
      'SELECT 2;',
    ],
  );
  assert.deepEqual(diagnostics, []);
});

test('tracks nested CASE ... END inside a BEGIN ATOMIC body', () => {
  const dump = [
    `CREATE FUNCTION public.chooser() RETURNS integer LANGUAGE sql`,
    `BEGIN ATOMIC`,
    `  SELECT CASE WHEN true THEN CASE WHEN false THEN 1 ELSE 2 END ELSE 3 END;`,
    `  SELECT 2;`,
    `END;`,
    `SELECT 3;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [dump.slice(0, dump.indexOf('END;\nSELECT 3;') + 'END;'.length), 'SELECT 3;'],
  );
  assert.deepEqual(diagnostics, []);
});

test('ignores CASE, END, and semicolons inside comments, strings, and dollar quotes in a BEGIN ATOMIC body', () => {
  const dump = [
    `CREATE FUNCTION public.lexical() RETURNS integer LANGUAGE sql`,
    `BEGIN ATOMIC`,
    `  SELECT 'CASE; END' AS a;`,
    `  -- CASE; END`,
    `  /* CASE; END /* nested END; CASE */ */`,
    `  SELECT $$CASE; END$$ AS b;`,
    `  SELECT $tag$ END; CASE $tag$ AS c;`,
    `  SELECT 1;`,
    `END;`,
    `SELECT 2;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [dump.slice(0, dump.indexOf('END;\nSELECT 2;') + 'END;'.length), 'SELECT 2;'],
  );
  assert.deepEqual(diagnostics, []);
});

test('does not let AS aliases or a nested SELECT begin atomic corrupt BEGIN ATOMIC depth', () => {
  const dump = [
    `CREATE FUNCTION public.aliased() RETURNS integer LANGUAGE sql`,
    `BEGIN ATOMIC`,
    `  SELECT 1 AS end;`,
    `  SELECT 1 AS case;`,
    `  SELECT begin atomic FROM t;`,
    `  SELECT 2;`,
    `END;`,
    `SELECT 3;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [dump.slice(0, dump.indexOf('END;\nSELECT 3;') + 'END;'.length), 'SELECT 3;'],
  );
  assert.deepEqual(diagnostics, []);
});

test('leaves BEGIN ATOMIC inside an AS dollar-quoted body untouched', () => {
  const dump = [
    `CREATE FUNCTION public.wrapped() RETURNS integer LANGUAGE sql`,
    `AS $$BEGIN ATOMIC SELECT 1; SELECT 2; END;$$;`,
    `SELECT 2;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [
      `CREATE FUNCTION public.wrapped() RETURNS integer LANGUAGE sql\nAS $$BEGIN ATOMIC SELECT 1; SELECT 2; END;$$;`,
      'SELECT 2;',
    ],
  );
  assert.deepEqual(diagnostics, []);
});

test('splits two BEGIN ATOMIC routines and surrounding transaction statements normally', () => {
  const dump = [
    `BEGIN;`,
    `CREATE FUNCTION public.first() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
    `CREATE OR REPLACE PROCEDURE public.second() LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 ELSE 2 END; END;`,
    `COMMIT;`,
    `SELECT 3;`,
  ].join('\n');
  const { statements, diagnostics } = preprocessDump(dump);

  assert.deepEqual(
    statements.map((statement) => statement.sql),
    [
      `BEGIN;`,
      `CREATE FUNCTION public.first() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
      `CREATE OR REPLACE PROCEDURE public.second() LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 ELSE 2 END; END;`,
      `COMMIT;`,
      'SELECT 3;',
    ],
  );
  assert.deepEqual(diagnostics, []);
});

test('does not treat BEGIN ATOMIC in a non-routine statement or transaction as a block', () => {
  const cases: ReadonlyArray<{ readonly dump: string; readonly statements: readonly string[] }> = [
    {
      dump: `SELECT begin atomic FROM t;\nSELECT 2;`,
      statements: [`SELECT begin atomic FROM t;`, 'SELECT 2;'],
    },
    {
      dump: `BEGIN WORK;\nSELECT 1;\nCOMMIT;`,
      statements: ['BEGIN WORK;', 'SELECT 1;', 'COMMIT;'],
    },
  ];

  for (const { dump, statements } of cases) {
    const result = preprocessDump(dump);
    assert.deepEqual(
      result.statements.map((statement) => statement.sql),
      statements,
      dump,
    );
    assert.deepEqual(result.diagnostics, [], dump);
  }
});

test('does not open an atomic block after a top-level RETURN or inside parentheses', () => {
  const cases: ReadonlyArray<{ readonly dump: string; readonly statements: readonly string[] }> = [
    {
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN (SELECT begin atomic FROM t);`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN (SELECT begin atomic FROM t);`,
      ],
    },
    {
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN 1 BEGIN ATOMIC SELECT 1 END;`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN 1 BEGIN ATOMIC SELECT 1 END;`,
      ],
    },
    {
      // If RETURN did not suppress block opening, BEGIN ATOMIC would swallow the following
      // statements and produce a single routine slice.
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN 1 BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN 1 BEGIN ATOMIC SELECT 1;`,
        `SELECT 2;`,
        `END;`,
        `SELECT 3;`,
      ],
    },
    {
      // A nested `begin atomic` inside parentheses is a plain expression, not a block opener.
      dump: `CREATE FUNCTION f(a int DEFAULT ((SELECT begin atomic))) RETURNS int LANGUAGE sql RETURN 1; SELECT 2;`,
      statements: [
        `CREATE FUNCTION f(a int DEFAULT ((SELECT begin atomic))) RETURNS int LANGUAGE sql RETURN 1;`,
        `SELECT 2;`,
      ],
    },
    {
      // A RETURN body suppresses block opening only within its own statement; the next routine
      // must still open its BEGIN ATOMIC block.
      dump: `CREATE FUNCTION r() RETURNS int LANGUAGE sql RETURN 1;\nCREATE FUNCTION a() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION r() RETURNS int LANGUAGE sql RETURN 1;`,
        `CREATE FUNCTION a() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // A comment between BEGIN and ATOMIC is still trivia and still opens the block.
      dump: `CREATE FUNCTION c() RETURNS int LANGUAGE sql BEGIN /* c */ ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION c() RETURNS int LANGUAGE sql BEGIN /* c */ ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // A newline between BEGIN and ATOMIC is still trivia and still opens the block.
      dump: `CREATE FUNCTION nl() RETURNS int LANGUAGE sql BEGIN\nATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION nl() RETURNS int LANGUAGE sql BEGIN\nATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // A routine named `return` must not look like a RETURN body.
      dump: `CREATE FUNCTION return() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION return() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // A schema-qualified routine named `return` must not look like a RETURN body.
      dump: `CREATE FUNCTION public.return() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION public.return() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // A procedure named `return` must not look like a RETURN body.
      dump: `CREATE PROCEDURE return() LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE PROCEDURE return() LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `return` as a return type must not look like a RETURN body.
      dump: `CREATE FUNCTION f() RETURNS return LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS return LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `RETURNS SETOF return` puts `return` after SETOF, not RETURNS.
      dump: `CREATE FUNCTION f() RETURNS SETOF return LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS SETOF return LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `return` as a SET option value after TO must not look like a RETURN body.
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path TO return BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path TO return BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `return` as a SET option value after `=` must not look like a RETURN body.
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET work_mem = return BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET work_mem = return BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `return` after a comma in a SET value list must not look like a RETURN body.
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path TO a, return BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path TO a, return BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `return` as a SET option name after SET must not look like a RETURN body.
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET return TO a BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET return TO a BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `return` as a SUPPORT function name must not look like a RETURN body.
      dump: `CREATE FUNCTION f() RETURNS int LANGUAGE sql SUPPORT return BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS int LANGUAGE sql SUPPORT return BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
    {
      // `return` as a column name inside `RETURNS TABLE (...)` is inside parentheses.
      dump: `CREATE FUNCTION f() RETURNS TABLE (return int) LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END; SELECT 3;`,
      statements: [
        `CREATE FUNCTION f() RETURNS TABLE (return int) LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;`,
        `SELECT 3;`,
      ],
    },
  ];

  for (const { dump, statements } of cases) {
    const result = preprocessDump(dump);
    assert.deepEqual(
      result.statements.map((statement) => statement.sql),
      statements,
      dump,
    );
    assert.deepEqual(result.diagnostics, [], dump);
  }

  const unchanged = [
    `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN 1;`,
    `CREATE FUNCTION g() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;`,
  ].join('\n');
  const result = preprocessDump(unchanged);
  assert.deepEqual(
    result.statements.map((statement) => statement.sql),
    [
      `CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN 1;`,
      `CREATE FUNCTION g() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;`,
    ],
  );
  assert.deepEqual(result.diagnostics, []);
});
