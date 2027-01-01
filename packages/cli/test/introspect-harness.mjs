/*
 * Spawned `introspect` harness for tests that need a real working directory, real filesystem
 * publication, or the publish spy. It registers the built command with a fake catalog reader whose
 * answer comes from `SCHEMAMILL_INTROSPECT_ANSWER` (JSON `{ result }` or `{ error: { message } }`),
 * so no live database and no `psql` are involved.
 */
import { Command } from 'commander';

import { registerIntrospect } from '../dist/introspect.js';

const raw = process.env.SCHEMAMILL_INTROSPECT_ANSWER;
if (raw === undefined) {
  process.stderr.write('introspect harness: SCHEMAMILL_INTROSPECT_ANSWER is not set\n');
  process.exit(1);
}
const answer = JSON.parse(raw);
const reader = {
  introspect() {
    if ('error' in answer) {
      return Promise.reject(new Error(answer.error.message));
    }
    return Promise.resolve(answer.result);
  },
};

const program = new Command();
program.name('schemamill');
registerIntrospect(program, reader);
await program.parseAsync(['node', 'schemamill', 'introspect', ...process.argv.slice(2)]);
