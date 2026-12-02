import test from 'node:test';
import assert from 'node:assert/strict';

test('publication scanner rejects private files and secrets without exposing their values', async () => {
  const {findings} = await import('../scripts/check-publication.mjs');
  const secret = 'ghp_' + 'a'.repeat(40);
  assert(findings('README.md', secret).includes('GitHub credential'));
  assert(findings('.env', '').includes('private configuration file'));
  assert(findings('backup/state.sqlite', '').length > 0);
  assert(findings('.codeorbit/config.json', '').length > 0);
  assert(findings('project/.codeorbit-uploads/message-test/private.txt', '').length > 0);
  assert(findings('src/index.ts', 'private-value', ['private-value']).length > 0);
  assert.deepEqual(findings('.env.example', 'DISCORD_BOT_TOKEN=\n'), []);
  assert.deepEqual(findings('config.example.json', '{"token":"YOUR_TOKEN"}'), []);
  assert(!findings('README.md', secret).join(' ').includes(secret));
});
