import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getKiroClientProfile, type UpstreamOperation } from '../../src/kiro/client-profile.js';
import { operationRequest, RETRY_HEADERS } from '../../src/kiro/operation-request.js';
import { applyRetryHeaders } from '../../src/kiro/retry-executor.js';
import { orderHeaders, wireTransport } from '../../src/kiro/wire-order.js';
import { wireJson } from '../helpers/wire.js';

/** 网关有意多发的 optout 头(隐私硬约束)之外的头名。 */
function withoutOptout(names: readonly string[]): string[] {
  return names.filter((n) => n !== 'x-amzn-codewhisperer-optout');
}

describe('header order and casing', () => {
  let server: http.Server;
  let url: string;
  let raw: string[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      raw = req.rawHeaders.filter((_, i) => i % 2 === 0);
      req.resume().on('end', () => res.end('{}'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('puts the captured names on the socket in the captured order, axios-added ones included', async () => {
    const order = [
      'content-type',
      'content-length',
      'user-agent',
      'host',
      'Authorization',
      'Connection',
    ];
    await axios.post(url, '{}', {
      headers: {
        accept: false,
        'accept-encoding': false,
        connection: 'keep-alive',
        host: 'example',
        'user-agent': 'x',
        Authorization: 'Bearer t',
        'content-type': 'application/json',
      },
      transport: wireTransport(order),
    });
    expect(raw).toEqual(order);
  });

  it('does not let Node add a Connection header the capture does not have (Rust shell operations)', async () => {
    // GetUsageLimits / OIDC 刷新由 Rust 外壳发,抓包里没有 Connection;头里没给时 Node 会自己补 keep-alive
    const order = ['content-type', 'content-length', 'user-agent', 'host'];
    await axios.post(url, '{}', {
      headers: {
        accept: false,
        'accept-encoding': false,
        host: 'example',
        'user-agent': 'x',
        'content-type': 'application/json',
      },
      transport: wireTransport(order),
    });
    expect(raw).toEqual(order);
  });

  it('every operation reaches the socket with exactly the captured header names', async () => {
    const profile = getKiroClientProfile();
    for (const op of Object.keys(profile.requests) as UpstreamOperation[]) {
      const req = operationRequest(op, 'example', 'tok');
      const headers = { ...req.headers };
      applyRetryHeaders(headers, '00000000-0000-4000-8000-000000000000', 1, RETRY_HEADERS[op]);
      // 按请求填的头由 provider 加(CreateResponse 的 profile、GAR 的模式),这里补上同名占位
      if (op === 'createResponse') headers['x-amzn-kiro-profile'] = 'arn';
      if (op === 'generateAssistantResponse') headers['x-amzn-kiro-mode-identifier'] = 'm';
      await axios.post(url, '{}', { headers, transport: req.transport });
      // GAR / InvokeMCP 多带 optout:有意的偏离(隐私硬约束,见 PITFALLS「kiro-cli V3(KAS)的 wire」)
      expect(withoutOptout(raw), op).toEqual(withoutOptout(profile.requests[op].headerOrder ?? []));
    }
  });

  it('keeps headers the capture does not know about, at the end', () => {
    expect(Object.keys(orderHeaders({ extra: '1', B: '2', a: '3' }, ['A', 'b']))).toEqual([
      'A',
      'b',
      'extra',
    ]);
  });

  it('leaves axios alone when the profile carries no order', () => {
    expect(wireTransport(undefined)).toBeUndefined();
  });

  it('the shipped fixture records an order for every operation', () => {
    for (const [op, shape] of Object.entries(getKiroClientProfile().requests)) {
      const names = shape.headerOrder?.map((n) => n.toLowerCase()) ?? [];
      expect(names, op).toContain('authorization');
      // 有意多发的 optout 之外,静态头都应出现在抓到的顺序里
      const unknown = Object.keys(shape.headers).filter((h) => !names.includes(h));
      expect(withoutOptout(unknown), op).toEqual([]);
    }
  });

  it('each operation carries exactly the retry headers that were captured for it', () => {
    const retryHeaders = /^(amz-sdk-|x-amzn-kiro-attempt$)/;
    for (const op of Object.keys(RETRY_HEADERS) as UpstreamOperation[]) {
      const { headers } = operationRequest(op, 'h', 't');
      applyRetryHeaders(headers, 'id', 1, RETRY_HEADERS[op]);
      const captured = getKiroClientProfile().requests[op].headerOrder ?? [];
      expect(
        Object.keys(headers)
          .filter((n) => retryHeaders.test(n))
          .sort(),
        op,
      ).toEqual(captured.filter((n) => retryHeaders.test(n)).sort());
    }
  });
});

describe('body member order', () => {
  it('follows the upstream schema on structural nodes and leaves opaque payloads untouched', () => {
    const body = wireJson({
      profileArn: 'arn',
      additionalModelRequestFields: { output_config: { effort: 'high' } },
      agentMode: 'vibe',
      conversationState: {
        conversationId: 'c',
        rootConversationId: 'c',
        agentTaskType: 'vibe',
        history: [
          {
            kind: 'assistant',
            assistantResponseMessage: {
              toolUses: [
                { toolUseId: 'i', name: 'n', input: { z: 1, a: { modelId: 1, content: 2 } } },
              ],
              content: 'x',
            },
          },
        ],
        currentMessage: {
          userInputMessage: {
            modelId: 'm',
            images: [],
            origin: 'KIRO_CLI',
            content: 'hi',
            userInputMessageContext: {
              toolResults: [],
              tools: [
                {
                  toolSpecification: {
                    name: 't',
                    description: 'd',
                    inputSchema: { json: { type: 'object', properties: {} } },
                  },
                },
              ],
            },
          },
        },
      },
    });
    expect(body).toBe(
      '{"conversationState":{"currentMessage":{"userInputMessage":{"content":"hi",' +
        '"userInputMessageContext":{"tools":[{"toolSpecification":{"inputSchema":{"json":{"type":"object","properties":{}}},"name":"t","description":"d"}}]},' +
        '"origin":"KIRO_CLI","modelId":"m"}},"conversationId":"c",' +
        '"history":[{"assistantResponseMessage":{"content":"x","toolUses":[{"toolUseId":"i","name":"n","input":{"z":1,"a":{"modelId":1,"content":2}}}]}}],' +
        '"agentTaskType":"vibe","rootConversationId":"c"},"profileArn":"arn","agentMode":"vibe",' +
        '"additionalModelRequestFields":{"output_config":{"effort":"high"}}}',
    );
  });
});
