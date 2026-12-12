import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { mock, test } from 'node:test';

let language = 'en';
mock.module('./config.js', {
  namedExports: { getCurrentConfig: () => ({ branding: { language } }) },
});

const { translateBackend, translateNotification } = await import('./i18n-backend.js');

test('all packaged locales supply email and push translations, including regional variants', () => {
  const directory = new URL('./i18n/locales/', import.meta.url);
  for (const file of readdirSync(directory).filter(name => name.endsWith('.json'))) {
    const source = JSON.parse(readFileSync(new URL(file, directory), 'utf8'));
    const code = file.slice(0, -5);
    assert.equal(translateBackend('email.invitation.button', code), source.email.invitation.button);
    assert.equal(
      translateBackend('notifications.backend.photoDownloadedBody', code),
      source.notifications.backend.photoDownloadedBody
    );
  }
  assert.equal(translateBackend('email.invitation.button', 'FR-ca'), translateBackend('email.invitation.button', 'fr'));
});

test('falls back to English and only returns string entries from the catalog', () => {
  assert.equal(translateBackend('email.invitation.button', 'xx'), 'Accept Invitation');
  assert.equal(translateBackend('email.invitation'), 'email.invitation');
  assert.equal(translateBackend('toString'), 'toString');
  assert.equal(translateBackend('email.constructor.name'), 'email.constructor.name');
});

test('notification interpolation preserves literal replacement tokens and template-like input', async () => {
  const filename = '$& {{albumName}}.jpg';
  const variables = { filename, albumName: 'Spring' };
  assert.equal(
    await translateNotification('notifications.backend.photoDownloadedBody', variables),
    filename + ' from Spring was downloaded'
  );
});

test('localised login alerts use only the variables supplied by the login route', async () => {
  const variables = { userEmail: 'a@example.org', ipAddress: '192.0.2.10', location: 'Paris' };
  try {
    for (const file of readdirSync(new URL('./i18n/locales/', import.meta.url))) {
      if (!file.endsWith('.json')) continue;
      language = file.slice(0, -5);
      const result = await translateNotification('notifications.backend.failedLoginAttemptsBody', variables);
      assert.ok(!result.includes('{{'), language);
      for (const value of Object.values(variables)) assert.ok(result.includes(value), language);
    }
  } finally {
    language = 'en';
  }
});
