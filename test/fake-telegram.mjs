/** Telegram Bot API stand-in. Like the real one, a second getUpdates kicks out the first with a 409. */
import http from 'node:http';

export class FakeTelegram {
  constructor() {
    this.updates = [];
    this.conflicts = 0;
    this.answered = [];
    this.sent = [];
    this.polls = 0;
    this.nextId = 100;
    this.waiting = null;
  }

  tap(data) {
    const id = this.nextId++;
    this.updates.push({ update_id: id, callback_query: { id: String(id), data, from: { id: 1, username: 'owner' }, message: { chat: { id: 1, type: 'private' } } } });
    this.waiting?.();
  }

  async getUpdates({ offset = 0, timeout = 0 }) {
    this.polls++;
    this.updates = this.updates.filter((u) => u.update_id >= offset);
    if (this.waiting) {
      this.conflicts++;
      this.waiting('conflict');
    }
    if (!this.updates.length && timeout) {
      const why = await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(timeout * 1000, 1000));
        this.waiting = (w) => {
          clearTimeout(timer);
          resolve(w);
        };
      });
      if (why === 'conflict') return { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' };
      this.waiting = null;
    }
    return { ok: true, result: this.updates };
  }

  async listen() {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', async () => {
        const params = JSON.parse(body || '{}');
        const method = req.url.split('/').pop();
        let out = { ok: true, result: {} };
        if (method === 'getUpdates') out = await this.getUpdates(params);
        if (method === 'answerCallbackQuery') this.answered.push(params);
        if (method === 'sendMessage') this.sent.push(params);
        res.end(JSON.stringify(out));
      });
    });
    await new Promise((r) => this.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${this.server.address().port}`;
  }

  close() {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}
