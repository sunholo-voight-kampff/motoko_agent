import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const bridge = fileURLToPath(new URL('./assets/mcp-call.mjs', import.meta.url));

async function invoke(t, respond, args = ['--tool', 'read']) {
  const server = createServer((req, res) => {
    req.resume();
    respond(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { stdout } = await promisify(execFile)(process.execPath, [
    bridge, '--base-url', 'http://127.0.0.1:' + server.address().port,
    '--timeout-ms', '1500', ...args,
  ], { timeout: 5000 });
  return JSON.parse(stdout);
}

test('returns the matching result while the event stream is still open', async t => {
  const reply = await invoke(t, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(': heartbeat\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n');
    res.write('data: {"jsonrpc":"2.0","id":"1","result":{"text":"wrong"}}\n\n');
    res.write('event: message\r\ndata: {"jsonrpc":"2.0","id":1,\r\n');
    const end = Buffer.from('data: "result":{"content":[{"type":"text","text":"✓"}]}}\r\n\r\n');
    const split = end.indexOf('✓') + 1;
    res.write(end.subarray(0, split));
    setTimeout(() => res.write(end.subarray(split)), 15);
  });
  assert.deepEqual(reply, { output: '✓' });
});

test('notifications alone cannot produce a successful tool call', async t => {
  const reply = await invoke(t, res => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n');
  });
  assert.match(reply.error, /matching.*response/);
});

test('propagates the matching RPC error after an unrelated event', async t => {
  const reply = await invoke(t, res => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"jsonrpc":"2.0","id":2,"result":{}}\n\ndata: {"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"denied"}}\n\n');
  });
  assert.deepEqual(reply, { error: 'denied' });
});

test('plain JSON still lists tools', async t => {
  const reply = await invoke(t, res => {
    res.setHeader('Content-Type', 'application/json');
    res.end('{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"read"}]}}');
  }, ['--method', 'tools/list']);
  assert.deepEqual(JSON.parse(reply.output), [{ name: 'read' }]);
});

test('rejects a plain JSON reply to a different request', async t => {
  const reply = await invoke(t, res => {
    res.end('{"jsonrpc":"2.0","id":9,"result":{"text":"unrelated"}}');
  });
  assert.match(reply.error, /no matching JSON-RPC response/);
});

test('accepts a final data line without a MIME type or terminator', async t => {
  const reply = await invoke(t, res => {
    res.end('data: {"jsonrpc":"2.0","id":1,"result":{"text":"done"}}');
  });
  assert.deepEqual(reply, { output: 'done' });
});

test('ignores empty events and server requests with the same id', async t => {
  const reply = await invoke(t, res => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data:\n\ndata: {"jsonrpc":"2.0","id":1,"method":"ping"}\n\n' +
      'data: {"jsonrpc":"2.0","id":1,"result":{"isError":true,"text":"failed"}}\n\n');
  });
  assert.deepEqual(reply, { error: 'failed' });
});
