/**
 * Makes PASSCODE_HASH for the dashboard's passcode sign-in. Type the passcode when asked (it isn't
 * shown or saved anywhere); paste the line it prints into .env, set PASSCODE_ACTS_AS, and restart.
 *   docker compose exec bot npm run passcode-hash
 */
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { hashPasscode, PASSCODE_MIN_LENGTH } from './web/passcode.js';

function ask(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  let muted = true;
  const out = new Writable({
    write(chunk, _enc, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output: out, terminal: true });
  return new Promise((resolve) =>
    rl.question('', (answer) => {
      muted = false;
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    }),
  );
}

const code = await ask(`Passcode (at least ${PASSCODE_MIN_LENGTH} characters): `);
if (code.length < PASSCODE_MIN_LENGTH) {
  console.error(`Too short: use at least ${PASSCODE_MIN_LENGTH} characters (a few random words works well).`);
  process.exit(1);
}
if ((await ask('Again: ')) !== code) {
  console.error('They don’t match. Nothing was made.');
  process.exit(1);
}
console.log(`\nPASSCODE_HASH=${await hashPasscode(code)}`);
