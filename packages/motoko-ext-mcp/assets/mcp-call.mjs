#!/usr/bin/env node

function parseArg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  if (i < 0) return fallback;
  return process.argv[i + 1] ?? fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('invalid JSON response');
  }
}

function matchesRequest(message, id) {
  return message?.id === id && !Object.hasOwn(message, 'method')
    && (Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error'));
}

// SSE dispatches on a blank line. Keep partial lines and UTF-8 characters
// across chunks, including a CRLF split between two reads.
async function* eventData(stream) {
  let partial = '';
  let skipLF = false;
  let data = [];
  for await (const chunk of stream) {
    const text = skipLF && chunk.startsWith('\n') ? chunk.slice(1) : chunk;
    skipLF = chunk.endsWith('\r');
    const lines = text.split(/\r\n|\r|\n/);
    lines[0] = partial + lines[0];
    partial = lines.pop();
    for (const line of lines) {
      if (line === '') {
        if (data.length) yield data.join('\n');
        data = [];
      } else if (line === 'data' || line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  // Some servers close after the last data line without a blank line.
  if (partial.startsWith('data:')) data.push(partial.slice(5));
  if (data.length) yield data.join('\n');
}

async function* responseData(response) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'text/event-stream' && response.body) {
    yield* eventData(response.body.pipeThrough(new TextDecoderStream()));
    return;
  }

  const raw = (await response.text()).trim();
  if (!raw) throw new Error('empty response body');
  // Keep accepting finite SSE responses from servers missing the MIME type.
  if (/^data:/m.test(raw)) yield* eventData([raw]);
  else yield raw;
}

async function readReply(response, id) {
  // Returning closes the iterator and cancels the outstanding body read.
  for await (const data of responseData(response)) {
    if (!data.trim()) continue;
    const message = parseJson(data);
    if (matchesRequest(message, id)) return message;
  }
  throw new Error('no matching JSON-RPC response');
}

function mcpErrorToString(err) {
  if (!err) return 'unknown MCP error';
  if (typeof err.message === 'string' && err.message.trim() !== '') return err.message;
  return JSON.stringify(err);
}

function textFromResult(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const texts = [];
  for (const part of content) {
    if (part && typeof part.text === 'string') {
      texts.push(part.text);
    }
  }
  if (texts.length > 0) return texts.join('\n');
  if (typeof result?.text === 'string') return result.text;
  return JSON.stringify(result ?? {});
}

function buildRequestBody(method, tool, toolArgs) {
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', method: 'tools/list', params: {}, id: 1 };
  }

  return {
    jsonrpc: '2.0',
    method: method || 'tools/call',
    params: {
      name: tool,
      arguments: toolArgs,
    },
    id: 1,
  };
}

function buildRequestUrl(baseUrl, authStyle, apiKey, toolsCsv) {
  const url = new URL(baseUrl);

  // v0.2.5: "none" means public server, send no apiKey query param /
  // no Authorization header. authStyle === '' (no flag passed at all)
  // is also treated as no-auth — supports the auth_args() AILANG-side
  // branch that omits the flags entirely.
  if (authStyle === '' || authStyle === 'none') {
    // no query-param auth
  } else if (authStyle.startsWith('query:')) {
    const param = authStyle.slice('query:'.length).trim();
    if (param === '') return { error: 'invalid --auth-style query param' };
    url.searchParams.set(param, apiKey);
  } else if (!authStyle.startsWith('header:')) {
    return { error: 'invalid --auth-style (expected query:<param>, header:Bearer, or none)' };
  }

  if (toolsCsv.trim() !== '') {
    url.searchParams.set('tools', toolsCsv.trim());
  }

  return { value: url };
}

async function main() {
  const baseUrl = parseArg('--base-url', '');
  const authEnvVar = parseArg('--auth-env-var', '');
  const authStyle = parseArg('--auth-style', '');
  const toolsCsv = parseArg('--tools', '');
  const method = parseArg('--method', 'tools/call') || 'tools/call';
  const tool = parseArg('--tool', '');
  const argsJson = parseArg('--args-json', '{}');
  const timeoutMs = Number(parseArg('--timeout-ms', '30000')) || 30000;
  const dryRun = hasFlag('--dry-run');

  // v0.2.5: --auth-env-var and --auth-style become optional. Omitting
  // both means "no-auth": treated as a public MCP server (same as
  // passing --auth-style none). Earlier behaviour (both required) is
  // preserved as a strict mode whenever EITHER flag is present.
  if (!baseUrl) {
    printJson({ error: 'missing required flag: --base-url' });
    return;
  }
  const noAuth = (!authEnvVar && !authStyle) || authStyle === 'none';
  if (!noAuth && (!authEnvVar || !authStyle)) {
    printJson({ error: 'must provide both --auth-env-var and --auth-style, or neither (no-auth public server)' });
    return;
  }

  if (method !== 'tools/list' && !tool) {
    printJson({ error: 'missing --tool for tools/call' });
    return;
  }

  let toolArgs = {};
  if (method !== 'tools/list') {
    try {
      toolArgs = JSON.parse(argsJson || '{}');
    } catch {
      printJson({ error: 'invalid --args-json' });
      return;
    }
  }

  const apiKey = noAuth ? '' : (process.env[authEnvVar] || '');
  if (!noAuth && apiKey === '') {
    printJson({ error: `missing API key in env var ${authEnvVar}` });
    return;
  }

  const builtUrl = buildRequestUrl(baseUrl, authStyle, apiKey, toolsCsv);
  if (builtUrl.error) {
    printJson({ error: builtUrl.error });
    return;
  }
  const url = builtUrl.value;

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };

  if (authStyle.startsWith('header:')) {
    const headerMode = authStyle.slice('header:'.length).trim();
    if (headerMode !== 'Bearer') {
      printJson({ error: 'unsupported --auth-style header mode (expected header:Bearer)' });
      return;
    }
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const body = buildRequestBody(method, tool, toolArgs);

  if (dryRun) {
    printJson({
      output: JSON.stringify({
        url: url.toString(),
        method: 'POST',
        headers,
        body,
      }),
    });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const rawText = await response.text();
      const snippet = rawText.trim().slice(0, 240);
      const suffix = snippet ? `: ${snippet}` : '';
      printJson({ error: `HTTP ${response.status} ${response.statusText}${suffix}` });
      return;
    }

    const payload = await readReply(response, body.id);
    if (Object.hasOwn(payload, 'error')) {
      printJson({ error: mcpErrorToString(payload.error) });
      return;
    }

    if (method === 'tools/list') {
      const result = payload?.result;
      const tools = Array.isArray(result?.tools) ? result.tools : result;
      printJson({ output: JSON.stringify(tools ?? []) });
      return;
    }

    const result = payload?.result ?? {};
    const text = textFromResult(result);

    if (result?.isError === true) {
      printJson({ error: text || 'MCP tool returned isError=true' });
      return;
    }

    printJson({ output: text });
  } catch (err) {
    const msg = err && typeof err === 'object' && 'name' in err && err.name === 'AbortError'
      ? `request timed out after ${timeoutMs}ms`
      : String(err?.message || err);
    printJson({ error: msg });
  } finally {
    clearTimeout(timeout);
  }
}

main().catch((err) => {
  printJson({ error: String(err?.message || err) });
});
