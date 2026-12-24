import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import test from 'node:test';

// ~/.local/bin links straight to these files, so losing the bit breaks every caller.
for (const name of ['gemini-desktop-ctl', 'gemini-tg-bridge']) {
  test(`bin/${name}.mjs is executable`, () => {
    assert.ok(statSync(new URL(`../bin/${name}.mjs`, import.meta.url)).mode & 0o100);
  });
}
