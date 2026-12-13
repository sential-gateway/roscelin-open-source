// WCAG 2.1.4 Character Key Shortcuts: the panel's single-key shortcuts (n, e, /) can be turned off, and the choice is
// kept with the profile (export and import included).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultProfile, migrateProfile, exportProfile } from '../packages/schemas/src/profile.ts';

test('single-key shortcuts are on by default, also for profiles saved before the setting existed', () => {
  assert.equal(defaultProfile().singleKeyShortcuts, true);
  assert.equal(migrateProfile({ density: 'compact' }).singleKeyShortcuts, true);
});

test('turning them off is kept; anything but true or false is ignored', () => {
  assert.equal(migrateProfile({ singleKeyShortcuts: false }).singleKeyShortcuts, false);
  assert.equal(migrateProfile({ singleKeyShortcuts: 'no' }).singleKeyShortcuts, true);
  assert.equal(migrateProfile({ singleKeyShortcuts: 0 }).singleKeyShortcuts, true);
});

test('the setting travels with an exported profile', () => {
  const out = JSON.parse(exportProfile({ ...defaultProfile(), singleKeyShortcuts: false }));
  assert.equal(out.singleKeyShortcuts, false);
  assert.equal(migrateProfile(out).singleKeyShortcuts, false);
});
