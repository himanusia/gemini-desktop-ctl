import { execFileSync } from 'node:child_process';

const DEFAULT_ORCA_BIN = process.env.ORCA_BIN || '/usr/local/bin/orca';
const DEFAULT_APP = process.env.GEMINI_DESKTOP_APP || 'com.google.GeminiMacOS';

export class OrcaComputerBackend {
  constructor({ orcaBin = DEFAULT_ORCA_BIN, app = DEFAULT_APP, windowId = null, session = 'gemini-desktop-ctl' } = {}) {
    this.orcaBin = orcaBin;
    this.app = app;
    this.windowId = windowId;
    this.session = session;
  }

  _run(subcommand, args = [], { stdin = null, timeoutMs = 30000 } = {}) {
    const fullArgs = ['computer', subcommand, ...args, '--json'];
    let raw;
    try {
      raw = execFileSync(this.orcaBin, fullArgs, {
        encoding: 'utf8',
        input: stdin ?? undefined,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const stderr = err.stderr ? String(err.stderr).trim() : '';
      const stdout = err.stdout ? String(err.stdout).trim() : '';
      throw new Error(`orca computer ${subcommand} failed: ${stderr || stdout || err.message}`);
    }

    const parsed = JSON.parse(raw);
    if (!parsed.ok) {
      throw new Error(`orca computer ${subcommand} returned error: ${JSON.stringify(parsed.error || parsed)}`);
    }
    return parsed.result;
  }

  _targetArgs() {
    const args = ['--app', this.app];
    if (this.windowId != null) {
      args.push('--window-id', String(this.windowId));
    }
    if (this.session) {
      args.push('--session', this.session);
    }
    return args;
  }

  capabilities() {
    return this._run('capabilities');
  }

  listWindows() {
    return this._run('list-windows', ['--app', this.app]);
  }

  getAppState({ maxElements = 300, query = null } = {}) {
    const args = [...this._targetArgs(), '--no-screenshot', '--max-elements', String(maxElements)];
    if (query) {
      args.push('--query', query);
    }
    return this._run('get-app-state', args);
  }

  clickElement(elementIndex, { snapshotId = null } = {}) {
    const args = [...this._targetArgs(), '--no-screenshot', '--element', String(elementIndex)];
    if (snapshotId) {
      args.push('--snapshot-id', snapshotId);
    }
    return this._run('click', args);
  }

  setValue(elementIndex, text, { snapshotId = null } = {}) {
    const args = [...this._targetArgs(), '--no-screenshot', '--element', String(elementIndex), '--text-stdin'];
    if (snapshotId) {
      args.push('--snapshot-id', snapshotId);
    }
    return this._run('set-value', args, { stdin: text });
  }

  pasteText(text) {
    const args = [...this._targetArgs(), '--no-screenshot', '--text-stdin'];
    return this._run('paste-text', args, { stdin: text });
  }

  pressKey(key) {
    const args = [...this._targetArgs(), '--no-screenshot', '--key', key];
    return this._run('press-key', args);
  }

  hotkey(keyCombo) {
    const args = [...this._targetArgs(), '--no-screenshot', '--key', keyCombo];
    return this._run('hotkey', args);
  }
}
