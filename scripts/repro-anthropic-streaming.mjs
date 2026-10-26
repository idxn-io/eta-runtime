#!/usr/bin/env node
/**
 * Repro for "Streaming is required for operations that may take longer than 10 minutes".
 * Uses ANTHROPIC_API_KEY from env (or ~/.eta/.env). Never prints the key.
 *
 *   node scripts/repro-anthropic-streaming.mjs [model] [imagePath]
 *
 * Cases:
 *  1. OLD style: messages.create({max_tokens: 32000})        -> expect client-side throw
 *  2. NEW style: messages.stream({max_tokens: 32000}).finalMessage() -> succeeds
 *  3. NEW style + base64 image                               -> succeeds
 * All cases ask for a tiny reply, so cost is a few hundred tokens.
 */
import Anthropic from '@anthropic-ai/sdk';
import * as fs from 'node:fs';
import * as os from 'node:os';

if (!process.env.ANTHROPIC_API_KEY) {
  const envPath = `${os.homedir()}/.eta/.env`;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^ANTHROPIC_API_KEY=(.*)$/);
    if (m) process.env.ANTHROPIC_API_KEY = m[1].replace(/^['"]|['"]$/g, '');
  }
}
const model = process.argv[2] ?? 'claude-opus-5-5';
const imagePath = process.argv[3] ?? new URL('./fixtures/pixel.png', import.meta.url).pathname;
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
console.log(`SDK ${JSON.parse(fs.readFileSync(new URL('../node_modules/@anthropic-ai/sdk/package.json', import.meta.url))).version}  model=${model}`);

const base = { model, max_tokens: 32000, messages: [{ role: 'user', content: 'Reply with exactly: ok' }] };
const show = (r) => `${JSON.stringify(r.content.filter(b => b.type === 'text').map(b => b.text).join('').slice(0, 40))} usage=${r.usage.input_tokens}in/${r.usage.output_tokens}out`;

try { const r = await client.messages.create(base); console.log('1 OLD create @32000: UNEXPECTED SUCCESS', show(r)); }
catch (e) { console.log('1 OLD create @32000: threw ->', e.constructor.name + ':', String(e.message).slice(0, 90)); }

try { const r = await client.messages.stream(base).finalMessage(); console.log('2 NEW stream @32000: OK', show(r)); }
catch (e) { console.log('2 NEW stream @32000: FAILED', e.constructor.name, e.message); process.exitCode = 1; }

try {
  const data = fs.readFileSync(imagePath).toString('base64');
  const r = await client.messages.stream({ ...base, messages: [{ role: 'user', content: [
    { type: 'text', text: 'What colour is this image? One word.' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
  ] }] }).finalMessage();
  console.log('3 NEW stream + image @32000: OK', show(r));
} catch (e) { console.log('3 NEW stream + image: FAILED', e.constructor.name, e.message); process.exitCode = 1; }
