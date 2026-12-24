import { execFileSync } from 'node:child_process';

const GEMINI = process.env.GEMINI_DESKTOP_APP || 'com.google.GeminiMacOS';
const TYPING_WITHIN_S = 10;

const run = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', timeout: 3000 });

/** Gemini is the app in front and the keyboard or mouse was used moments ago. */
function userIsInGemini() {
  try {
    const front = run('lsappinfo', ['front']).trim();
    if (!run('lsappinfo', ['info', '-only', 'bundleid', front]).includes(`"${GEMINI}"`)) return false;
    const idle = run('ioreg', ['-c', 'IOHIDSystem', '-d', '4']).match(/"HIDIdleTime" = (\d+)/);
    return Boolean(idle) && Number(idle[1]) / 1e9 < TYPING_WITHIN_S;
  } catch {
    return false; // not macOS, or no access: nothing to go by
  }
}

/** Changing what Gemini shows would send the user's keystrokes to another chat, so wait for a pause or give up. */
export async function waitForUser() {
  const deadline = Date.now() + Number(process.env.GEMINI_CTL_USER_WAIT_MS || 20000);
  while (userIsInGemini()) {
    if (Date.now() > deadline) throw new Error('The user is using Gemini right now. Nothing was done; try again later.');
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The window could not be used right now. That says nothing about the chat or the agent itself. */
export function isWindowUnavailable(err) {
  return /The user is using Gemini|background_unavailable|not answering accessibility requests/.test(String(err?.message || ''));
}
