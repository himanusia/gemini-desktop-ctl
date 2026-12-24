// Preloaded into the process under test: api.telegram.org goes to the fake server.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => realFetch(String(url).replace('https://api.telegram.org', process.env.FAKE_TELEGRAM_URL), opts);
