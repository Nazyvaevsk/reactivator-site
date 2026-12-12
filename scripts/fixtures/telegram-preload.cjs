// Test process only. Block all outgoing fetches except the mocked Telegram contract.
const assert = require('node:assert/strict');
const deliveries = new Set();
globalThis.fetch = async (url, init) => {
  assert.match(String(url), /^https:\/\/api\.telegram\.org\/botoffline-token\/(sendMessage|sendPhoto)$/);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.cache, 'no-store');
  const request = new Request(url, init);
  const form = await request.formData();
  assert.equal(form.get('chat_id'), 'offline-chat');
  assert.equal(form.has('method'), false);
  assert.equal(request.headers.has('X-Relay-Secret'), false);
  const method = String(url).split('/').pop();
  assert.ok(['sendMessage', 'sendPhoto'].includes(method));
  const value = method === 'sendPhoto' ? Buffer.from(await form.get('photo').arrayBuffer()).toString('base64') : form.get('text');
  const key = method + ':' + value;
  assert.ok(!deliveries.has(key), 'duplicate Telegram delivery');
  deliveries.add(key);
  if (method === 'sendPhoto') {
    assert.equal(form.get('photo').type, 'image/jpeg');
    assert.equal(form.get('photo').name, 'photo.jpg');
  }
  return Response.json({ ok: true, result: { message_id: deliveries.size } });
};
