import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { registerTckScripts, replyText, replyToolCall, routeByTag } from '../scripts/cli-compat/mock-llm/index.js';
import { createHubTracker, parseSseFrames } from './helpers/cli-compat-mock-llm-harness.js';

const { startHub, cleanupHubs } = createHubTracker();

afterEach(async () => {
  await cleanupHubs();
});

describe('MockLlmHub core protocols and primitives', () => {
  it('serves Anthropic Messages SSE (thinking + narration signature + text + tool_use), models and count_tokens', async () => {
    const hub = await startHub();
    hub.addRoute(
      routeByTag('[ANTHROPIC]', () => ({
        thinking: { text: 'Inspecting project files.', narration: true },
        text: 'Hello from Anthropic mock',
        toolCalls: [{ id: 'toolu_1', name: 'Read', arguments: { file_path: 'README.md' } }],
        chunkSize: 10,
        usage: { inputTokens: 111, outputTokens: 22, cacheReadTokens: 5 },
      })),
    );

    const modelsRes = await fetch(`${hub.url}/v1/models`, {
      headers: { 'anthropic-version': '2023-06-01' },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string; type: string }>; has_more: boolean };
    expect(modelsJson.has_more).toBe(false);
    expect(modelsJson.data.some((m) => m.id === 'claude-mock-4' && m.type === 'model')).toBe(true);

    const countRes = await fetch(`${hub.url}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-mock-4',
        system: [{ type: 'text', text: 'System rules' }],
        messages: [{ role: 'user', content: 'Count these tokens please' }],
      }),
    });
    expect(countRes.status).toBe(200);
    const countJson = (await countRes.json()) as { input_tokens: number };
    expect(countJson.input_tokens).toBeGreaterThan(0);

    const sseRes = await fetch(`${hub.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-mock-4',
        stream: true,
        system: [{ type: 'text', text: 'You are helpful.' }],
        tools: [{ name: 'Read', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: '[ANTHROPIC] test stream' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const frames = parseSseFrames(await sseRes.text());
    const events = frames.map((f) => JSON.parse(f.data) as Record<string, unknown>);

    expect(events[0]?.type).toBe('message_start');
    expect(events[events.length - 1]?.type).toBe('message_stop');

    const sigDelta = events.find(
      (e) => e.type === 'content_block_delta' && (e.delta as Record<string, unknown>)?.type === 'signature_delta',
    );
    const signature = ((sigDelta?.delta as Record<string, unknown>)?.signature ?? '') as string;
    expect(Buffer.from(signature.slice(0, 64), 'base64').includes('narration')).toBe(true);

    const textOut = events
      .filter((e) => e.type === 'content_block_delta' && (e.delta as Record<string, unknown>)?.type === 'text_delta')
      .map((e) => (e.delta as Record<string, unknown>).text as string)
      .join('');
    expect(textOut).toBe('Hello from Anthropic mock');

    const toolArgs = events
      .filter((e) => e.type === 'content_block_delta' && (e.delta as Record<string, unknown>)?.type === 'input_json_delta')
      .map((e) => (e.delta as Record<string, unknown>).partial_json as string)
      .join('');
    expect(JSON.parse(toolArgs)).toEqual({ file_path: 'README.md' });

    const msgDelta = events.find((e) => e.type === 'message_delta');
    expect((msgDelta?.delta as Record<string, unknown>)?.stop_reason).toBe('tool_use');
  });

  it('serves OpenAI Responses HTTP SSE with reasoning, text and function_call events', async () => {
    const hub = await startHub();
    hub.addRoute(
      routeByTag('[RESP-HTTP]', () => ({
        thinking: { text: 'Thinking about shell command' },
        text: 'Running tool now.',
        toolCalls: [{ id: 'call_resp_1', name: 'shell.exec_command', arguments: { cmd: 'echo hi' } }],
        chunkSize: 8,
        usage: { inputTokens: 80, outputTokens: 30, reasoningTokens: 12 },
      })),
    );

    const res = await fetch(`${hub.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-mock',
        stream: true,
        instructions: 'Be concise.',
        tools: [{ type: 'namespace', name: 'shell', tools: [{ type: 'function', name: 'exec_command' }] }],
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '[RESP-HTTP] go' }] }],
      }),
    });
    expect(res.status).toBe(200);
    const frames = parseSseFrames(await res.text());
    const events = frames.map((f) => JSON.parse(f.data) as Record<string, unknown>);
    const types = events.map((e) => e.type);

    expect(types[0]).toBe('response.created');
    expect(types).toContain('response.in_progress');
    expect(types).toContain('response.output_item.added');
    expect(types).toContain('response.reasoning_summary_part.added');
    expect(types).toContain('response.reasoning_summary_text.delta');
    expect(types).toContain('response.reasoning_summary_text.done');
    expect(types).toContain('response.reasoning_summary_part.done');
    expect(types).toContain('response.output_text.delta');
    expect(types).toContain('response.function_call_arguments.delta');
    expect(types).toContain('response.output_item.done');
    expect(types[types.length - 1]).toBe('response.completed');

    const assembledText = events
      .filter((e) => e.type === 'response.output_text.delta')
      .map((e) => e.delta as string)
      .join('');
    expect(assembledText).toBe('Running tool now.');
    expect(hub.requests()[0].toolNames).toEqual(['shell.exec_command']);
    expect(events.find(event => (event.item as { type?: string })?.type === 'function_call')?.item)
      .toMatchObject({ namespace: 'shell', name: 'exec_command' });

    const assembledArgs = events
      .filter((e) => e.type === 'response.function_call_arguments.delta')
      .map((e) => e.delta as string)
      .join('');
    expect(JSON.parse(assembledArgs)).toEqual({ cmd: 'echo hi' });
  });

  it('serves OpenAI Responses WebSocket multi-turn tool loop with previous_response_id', async () => {
    const hub = await startHub();
    hub.addRoute(
      routeByTag('[RESP-WS]', (req) => {
        if (req.toolResults.length > 0) {
          return replyText(`WS_DONE:${req.toolResults[0].toolName}=${req.toolResults[0].content}`);
        }
        return replyToolCall({
          id: 'call_ws_1',
          name: 'read_file',
          arguments: { path: 'package.json' },
        });
      }),
    );

    const ws = new WebSocket(`${hub.wsUrl}/v1/responses`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const receiveTurn = (): Promise<Array<Record<string, unknown>>> =>
      new Promise((resolve, reject) => {
        const collected: Array<Record<string, unknown>> = [];
        const onMsg = (buf: Buffer) => {
          const evt = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
          collected.push(evt);
          if (evt.type === 'response.completed' || evt.type === 'error') {
            ws.off('message', onMsg);
            resolve(collected);
          }
        };
        ws.on('message', onMsg);
        ws.once('error', reject);
      });

    // Turn 1: trigger tool call
    const turn1Promise = receiveTurn();
    ws.send(JSON.stringify({
      type: 'response.create',
      model: 'gpt-5-mock',
      tools: [{ type: 'function', name: 'read_file' }],
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '[RESP-WS] inspect' }] }],
    }));
    const turn1 = await turn1Promise;
    const completed1 = turn1.find((e) => e.type === 'response.completed') as Record<string, unknown>;
    const respId1 = ((completed1.response as Record<string, unknown>).id) as string;
    const fcArgs = turn1
      .filter((e) => e.type === 'response.function_call_arguments.delta')
      .map((e) => e.delta as string)
      .join('');
    expect(JSON.parse(fcArgs)).toEqual({ path: 'package.json' });

    // Turn 2: return function_call_output referencing previous_response_id
    const turn2Promise = receiveTurn();
    ws.send(JSON.stringify({
      type: 'response.create',
      model: 'gpt-5-mock',
      previous_response_id: respId1,
      input: [{ type: 'function_call_output', call_id: 'call_ws_1', output: 'name=riffet' }],
    }));
    const turn2 = await turn2Promise;
    const finalText = turn2
      .filter((e) => e.type === 'response.output_text.delta')
      .map((e) => e.delta as string)
      .join('');
    expect(finalText).toBe('WS_DONE:read_file=name=riffet');

    ws.close();
  });

  it('serves OpenAI Chat Completions SSE with reasoning_content, tool_calls, usage and [DONE]', async () => {
    const hub = await startHub();
    hub.addRoute(
      routeByTag('[CHAT]', () => ({
        thinking: { text: 'Deep reasoning' },
        text: 'Chat reply text',
        toolCalls: [{ id: 'call_chat_1', name: 'run_shell', arguments: { command: 'pwd' } }],
        chunkSize: 6,
      })),
    );

    const modelsRes = await fetch(`${hub.url}/v1/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { object: string; data: Array<{ id: string }> };
    expect(modelsJson.object).toBe('list');
    expect(modelsJson.data.some((m) => m.id === 'gpt-4o-mock')).toBe(true);

    const res = await fetch(`${hub.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mock',
        stream: true,
        tools: [{ type: 'function', function: { name: 'run_shell' } }],
        messages: [
          { role: 'system', content: 'Chat system' },
          { role: 'user', content: '[CHAT] hello' },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const frames = parseSseFrames(await res.text());
    expect(frames[frames.length - 1]?.data).toBe('[DONE]');

    const chunks = frames.slice(0, -1).map((f) => JSON.parse(f.data) as Record<string, unknown>);
    let reasoning = '';
    let content = '';
    let toolArgs = '';
    let sawUsage = false;

    for (const c of chunks) {
      if (c.usage) sawUsage = true;
      const choices = (c.choices ?? []) as Array<{ delta?: Record<string, unknown> }>;
      const delta = choices[0]?.delta;
      if (!delta) continue;
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      if (typeof delta.content === 'string') content += delta.content;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls as Array<{ function?: { arguments?: string } }>) {
          if (typeof tc.function?.arguments === 'string') toolArgs += tc.function.arguments;
        }
      }
    }

    expect(reasoning).toBe('Deep reasoning');
    expect(content).toBe('Chat reply text');
    expect(JSON.parse(toolArgs)).toEqual({ command: 'pwd' });
    expect(sawUsage).toBe(true);
  });

  it('serves Google Gemini SSE (?alt=sse), thought parts, functionCall, usageMetadata and models list', async () => {
    const hub = await startHub();
    hub.addRoute(
      routeByTag('[GEMINI]', () => ({
        thinking: { text: 'Gemini internal thought' },
        text: 'Gemini answer',
        toolCalls: [{ id: 'gem_1', name: 'search_files', arguments: { query: 'mock' } }],
        chunkSize: 7,
      })),
    );

    const modelsRes = await fetch(`${hub.url}/v1beta/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { models: Array<{ name: string }> };
    expect(modelsJson.models.some((m) => m.name === 'models/gemini-2.5-mock')).toBe(true);

    const res = await fetch(`${hub.url}/v1beta/models/gemini-2.5-mock:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: 'Gemini system' }] },
        tools: [{ functionDeclarations: [{ name: 'search_files' }] }],
        contents: [
          { role: 'user', parts: [{ text: '[GEMINI] run' }] },
          { role: 'user', parts: [{ text: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>Changed settings.</SYSTEM_MESSAGE>' }] },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const frames = parseSseFrames(await res.text());
    const payloads = frames.map((f) => JSON.parse(f.data) as Record<string, unknown>);

    let thought = '';
    let text = '';
    let fnCall: Record<string, unknown> | undefined;
    let sawUsage = false;

    for (const p of payloads) {
      if (p.usageMetadata) sawUsage = true;
      const candidates = (p.candidates ?? []) as Array<{ content?: { parts?: Array<Record<string, unknown>> } }>;
      for (const part of candidates[0]?.content?.parts ?? []) {
        if (part.thought === true && typeof part.text === 'string') thought += part.text;
        else if (typeof part.text === 'string') text += part.text;
        if (part.functionCall) fnCall = part.functionCall as Record<string, unknown>;
      }
    }

    expect(thought).toBe('Gemini internal thought');
    expect(text).toBe('Gemini answer');
    expect(fnCall?.name).toBe('search_files');
    expect(fnCall?.args).toEqual({ query: 'mock' });
    expect(sawUsage).toBe(true);
  });

  it('synchronizes deterministically with Barrier/Gate checkpoints (afterChunk & beforeFirstToken)', async () => {
    const hub = await startHub();
    hub.addRoute(
      routeByTag('[GATE-MID]', () => replyText('CHUNK_ONE_CHUNK_TWO', {
        chunkSize: 10,
        gates: {
          beforeFirstToken: 'gate:start',
          afterChunk: { index: 1, gate: 'gate:mid' },
        },
      })),
    );

    const responsePromise = fetch(`${hub.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-mock-4',
        stream: true,
        messages: [{ role: 'user', content: '[GATE-MID] pause test' }],
      }),
    });

    // Server stops at beforeFirstToken before emitting any text_delta
    await hub.gates.waitUntilReached('gate:start', 5_000);
    const res = await responsePromise;
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    let accumulated = '';
    const readLoop = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        accumulated += decoder.decode(value, { stream: true });
      }
    })();

    // Give a short window to verify no text_delta is emitted while gated at beforeFirstToken
    await new Promise((r) => setTimeout(r, 40));
    expect(accumulated).not.toContain('CHUNK_ONE_');

    // Release beforeFirstToken -> server emits chunk 1 then blocks at gate:mid
    hub.gates.release('gate:start');
    await hub.gates.waitUntilReached('gate:mid', 5_000);
    await new Promise((r) => setTimeout(r, 40));
    expect(accumulated).toContain('CHUNK_ONE_');
    expect(accumulated).not.toContain('CHUNK_TWO');

    // Release gate:mid -> server emits chunk 2 and completes stream
    hub.gates.release('gate:mid');
    await readLoop;
    expect(accumulated).toContain('CHUNK_TWO');
    expect(accumulated).toContain('message_stop');
  });

  it('isolates concurrent main turn, subagent worker and auxiliary title generation without cross-talk', async () => {
    const hub = await startHub();
    registerTckScripts(hub);

    // Main turn blocks at interrupt-mid-stream gate
    const mainFetch = fetch(`${hub.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-mock-4',
        stream: true,
        messages: [{ role: 'user', content: '[TCK:interrupt-mid-stream] hold main' }],
      }),
    });
    await hub.gates.waitUntilReached('interrupt-mid-stream', 5_000);

    // While main turn is paused, fire subagent worker + title generation concurrently
    const [subRes, titleRes] = await Promise.all([
      fetch(`${hub.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-mock-4',
          stream: false,
          messages: [{ role: 'user', content: '[TCK:subagent-worker] parallel job' }],
        }),
      }),
      fetch(`${hub.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-mock-4',
          stream: false,
          system: 'Generate a concise title for this conversation.',
          messages: [{ role: 'user', content: '[TCK:interrupt-mid-stream] hold main' }],
        }),
      }),
    ]);

    const subJson = (await subRes.json()) as { content: Array<{ text: string }> };
    const titleJson = (await titleRes.json()) as { content: Array<{ text: string }> };
    expect(subJson.content[0].text).toContain('TCK_SUBAGENT_WORKER_RESULT');
    expect(titleJson.content[0].text).toBe('Mock Session Title');

    // Now release main turn and verify its response is intact
    hub.gates.release('interrupt-mid-stream');
    const mainRes = await mainFetch;
    const mainFrames = parseSseFrames(await mainRes.text());
    const mainOutput = mainFrames
      .map((f) => JSON.parse(f.data) as Record<string, unknown>)
      .filter((e) => e.type === 'content_block_delta' && (e.delta as Record<string, unknown>)?.type === 'text_delta')
      .map((e) => (e.delta as Record<string, unknown>).text as string)
      .join('');
    expect(mainOutput).toBe('TCK_MID_CHUNK_ONE TCK_MID_CHUNK_TWO TCK_MID_CHUNK_THREE');
  });

  it('returns protocol-native HTTP 417 mismatch errors on unmatched requests across all 5 transports', async () => {
    const hub = await startHub({ strict: true });

    // 1. Anthropic
    const anth = await fetch(`${hub.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-mock-4',
        tools: [{ name: 'Bash' }],
        messages: [{ role: 'user', content: 'unexpected anthropic prompt' }],
      }),
    });
    expect(anth.status).toBe(417);
    const anthBody = (await anth.json()) as { type: string; error: { type: string; message: string } };
    expect(anthBody.type).toBe('error');
    expect(anthBody.error.message).toContain('anthropic-messages');
    expect(anthBody.error.message).toContain('Bash');

    // 2. OpenAI Responses HTTP
    const respHttp = await fetch(`${hub.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-mock', input: 'unexpected responses prompt' }),
    });
    expect(respHttp.status).toBe(417);
    const respHttpBody = (await respHttp.json()) as { error: { code: string; message: string } };
    expect(respHttpBody.error.code).toBe('mock_route_mismatch');
    expect(respHttpBody.error.message).toContain('openai-responses');

    // 3. OpenAI Responses WS
    const ws = new WebSocket(`${hub.wsUrl}/v1/responses`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const wsErr = await new Promise<Record<string, unknown>>((resolve) => {
      ws.once('message', (buf) => resolve(JSON.parse(buf.toString('utf8')) as Record<string, unknown>));
      ws.send(JSON.stringify({ type: 'response.create', model: 'gpt-5-mock', input: 'unexpected ws prompt' }));
    });
    expect(wsErr.type).toBe('error');
    expect((wsErr.error as Record<string, unknown>).status).toBe(417);
    expect((wsErr.error as Record<string, unknown>).message).toContain('openai-responses-ws');
    ws.close();

    // 4. OpenAI Chat
    const chat = await fetch(`${hub.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mock', messages: [{ role: 'user', content: 'unexpected chat prompt' }] }),
    });
    expect(chat.status).toBe(417);
    const chatBody = (await chat.json()) as { error: { message: string } };
    expect(chatBody.error.message).toContain('openai-chat');

    // 5. Gemini
    const gem = await fetch(`${hub.url}/v1beta/models/gemini-2.5-mock:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'unexpected gemini prompt' }] }] }),
    });
    expect(gem.status).toBe(417);
    const gemBody = (await gem.json()) as { error: { code: number; status: string; message: string } };
    expect(gemBody.error.code).toBe(417);
    expect(gemBody.error.message).toContain('google-generative-ai');
  });
});
