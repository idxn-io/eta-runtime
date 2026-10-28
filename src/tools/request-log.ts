/**
 * src/tools/request-log.ts
 *
 * One record per model call: who, what model, why it stopped, what blocks came
 * back, token usage, provider request id. Records METADATA only, never message
 * content, so the log is safe to keep and grep.
 *
 * Output:
 *   - one compact console line (journald), with WARN level on anomalies
 *     (refusal, empty, max_tokens, unknown stop reason)
 *   - one JSON line appended to $ETA_REQUEST_LOG (default ~/.eta/logs/requests.jsonl)
 *
 * The provider request id (req_...) is what Anthropic support needs to look up a
 * specific call, e.g. to tell a classifier refusal from a model-side empty turn.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InferenceResult } from '../providers/index.js';

const LOG_PATH =
  process.env.ETA_REQUEST_LOG ?? path.join(os.homedir(), '.eta', 'logs', 'requests.jsonl');

let dirReady = false;

export interface InferenceLogEntry {
  sessionKey: string;
  iteration: number;
  model: string;
  streamed: boolean;
  /** Number of messages sent in the request */
  messages: number;
  result: InferenceResult;
}

export function logInferenceResponse(entry: InferenceLogEntry): void {
  const { result } = entry;
  const textChars = result.content?.length ?? 0;
  const toolNames = result.toolCalls?.map((t) => t.name) ?? [];
  const empty = textChars === 0 && toolNames.length === 0;
  const anomaly =
    empty ||
    result.stopReason === 'refusal' ||
    result.stopReason === 'max_tokens' ||
    result.stopReason === 'other';

  const record = {
    ts: new Date().toISOString(),
    session: entry.sessionKey,
    iter: entry.iteration,
    model: result.model || entry.model,
    streamed: entry.streamed,
    msgs: entry.messages,
    stop: result.stopReason,
    rawStop: result.rawStopReason,
    blocks: result.diag?.blockTypes,
    textChars,
    thinkingChars: result.diag?.thinkingChars ?? result.thinking?.length ?? 0,
    tools: toolNames,
    in: result.usage.inputTokens,
    cacheRead: result.usage.cacheReadTokens ?? 0,
    cacheWrite: result.usage.cacheCreationTokens ?? 0,
    out: result.usage.outputTokens,
    latencyMs: result.diag?.latencyMs,
    requestId: result.diag?.requestId,
    messageId: result.diag?.messageId,
    empty,
  };

  const line =
    `[request] ${record.session} it=${record.iter} ${record.model} ` +
    `stop=${record.rawStop ?? record.stop} blocks=[${(record.blocks ?? []).join(',')}] ` +
    `text=${textChars} think=${record.thinkingChars} tools=${toolNames.length ? toolNames.join(',') : '-'} ` +
    `in=${record.in}+${record.cacheRead}c out=${record.out} ` +
    `${record.latencyMs !== undefined ? `${record.latencyMs}ms ` : ''}` +
    `req=${record.requestId ?? '?'}`;

  if (anomaly) console.warn(`${line} ⚠ ${empty ? 'EMPTY ' : ''}${result.stopReason.toUpperCase()}`);
  else console.log(line);

  try {
    if (!dirReady) {
      fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
      dirReady = true;
    }
    fs.appendFileSync(LOG_PATH, JSON.stringify(record) + '\n', 'utf-8');
  } catch (err) {
    // Never let logging break inference
    console.error(`[request] failed to write ${LOG_PATH}:`, err instanceof Error ? err.message : err);
  }
}
