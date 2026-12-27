/**
 * 上游请求按 kiro-cli V3(KAS)的形态发出。对话有两条 API,走哪条由上游下发的功能开关决定:
 *   - CreateResponse:`POST /v1/responses`,头里带 origin / profile,不带 `amz-sdk-*`;
 *   - GenerateAssistantResponse:`POST /`,awsJson1_0,`KiroRuntimeService.*` target。
 * 真相源 `kiro/provider.ts`(路由与按请求变化的头)、`kiro/client-profile.ts`(静态头)、
 * `kiro/feature-config.ts`(开关)。
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { featureConfigKey } from '../../src/kiro/feature-config.js';
import { createUserInputMessage } from '../../src/kiro/model/requests/conversation.js';
import type { KiroRequest } from '../../src/kiro/model/requests/kiro.js';
import { KiroProvider } from '../../src/kiro/provider.js';
import type { SingleTokenManager } from '../../src/kiro/token-manager.js';

const ARN = 'arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST';
const HOST = 'https://runtime.us-east-1.kiro.dev';

const CREATE_RESPONSE_FLAGS = {
  [featureConfigKey('create_response_api')]: 'create_response',
  [featureConfigKey('create_response_api_auxiliary')]: 'create_response',
  [featureConfigKey('vibe_to_default_v2_routing_enabled')]: true,
};

interface Sent {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string | false>;
}

/**
 * `configuration` = 上游下发的开关;传 Error 则开关请求失败。`replies` 逐次决定对话请求的响应。
 * `modelPages` 逐页决定模型列表的响应,用完后一律回最后一页。
 */
function makeProvider(
  configuration: Record<string, unknown> | Error = {},
  replies: Array<{ status: number; data: string }> = [],
  modelPages: Array<{ status?: number; data?: unknown }> = [],
) {
  const tokenManager = {
    config: () => ({ region: 'us-east-1', upstreamMaxSockets: 4 }),
    acquireContext: async () => ({
      credentials: { accessToken: 'tok', region: 'us-east-1', profileArn: ARN },
      token: 'tok',
    }),
    forceRefreshToken: vi.fn(async () => 'tok'),
  } as unknown as SingleTokenManager;
  const provider = new KiroProvider(tokenManager);
  const featureCalls: Sent[] = [];
  const modelCalls: Sent[] = [];
  const sent: Sent[] = [];
  const client = (provider as unknown as { client: { post: unknown } }).client;
  client.post = vi.fn(
    async (url: string, body: string, cfg: { headers: Record<string, string> }) => {
      const call = { url, body: JSON.parse(body), headers: { ...cfg.headers } };
      if (cfg.headers['x-amz-target'] === 'KiroRuntimeService.GetFeatureConfiguration') {
        featureCalls.push(call);
        if (configuration instanceof Error) throw configuration;
        return { status: 200, headers: {}, data: { configuration } };
      }
      if (cfg.headers['x-amz-target'] === 'KiroControlPlaneBearerService.ListAvailableModels') {
        modelCalls.push(call);
        const page = modelPages[Math.min(modelCalls.length, modelPages.length) - 1];
        return { status: page?.status ?? 200, headers: {}, data: page?.data };
      }
      const reply = replies[sent.length];
      sent.push(call);
      return {
        status: reply?.status ?? 200,
        headers: {},
        data: Buffer.from(reply?.data ?? ''),
        config: {},
      };
    },
  );
  return { provider, sent, featureCalls, modelCalls, tokenManager };
}

const user = (content: string) => ({
  ...createUserInputMessage(content, 'claude-opus-5.5'),
  origin: 'KIRO_CLI',
});

/** 主会话不带 agentMode(由发送层填);subagent 传入它自己的模式。 */
const conversation = (agentMode?: string): KiroRequest => ({
  conversationState: {
    conversationId: 'sess_1',
    rootConversationId: 'sess_1',
    agentContinuationId: 'turn-1',
    agentTaskType: 'vibe',
    chatTriggerType: 'MANUAL',
    currentMessage: { userInputMessage: user('hi') },
    history: [],
  },
  agentMode,
});

describe('upstream wire follows kiro-cli V3 (KAS)', () => {
  it('GenerateAssistantResponse: root path, KAS target / UA / headers, profileArn in body', async () => {
    const { provider, sent } = makeProvider();
    await provider.callApi(conversation());
    const [req] = sent;
    expect(req.url).toBe(`${HOST}/`);
    expect(req.headers['x-amz-target']).toBe('KiroRuntimeService.GenerateAssistantResponse');
    expect(req.headers['user-agent']).toMatch(/^aws-sdk-js\/.* api\/kiroruntime#/);
    expect(req.headers['x-amzn-kiro-client-attribution']).toBe('kiro-cli');
    // 没有开关 = profile 录到的默认模式
    expect(req.headers['x-amzn-kiro-mode-identifier']).toBe('default-v2');
    expect(req.headers['x-amzn-codewhisperer-optout']).toBe('true');
    expect(req.headers.connection).toBe('keep-alive');
    expect(req.headers.accept).toBe(false);
    expect(req.headers['accept-encoding']).toBe(false);
    expect(req.headers['x-amzn-kiro-attempt']).toBe('1;max=3');
    expect(req.headers['amz-sdk-request']).toBe('attempt=1; max=3');
    expect(req.headers).not.toHaveProperty('x-amzn-kiro-profile');
    expect(req.body).toMatchObject({ profileArn: ARN, agentMode: 'default-v2' });
  });

  it('CreateResponse: /v1/responses, no target / amz-sdk headers, profileArn in header and body', async () => {
    const { provider, sent } = makeProvider(CREATE_RESPONSE_FLAGS);
    await provider.callApi(conversation());
    const [req] = sent;
    expect(req.url).toBe(`${HOST}/v1/responses`);
    expect(Object.keys(req.headers).sort()).toEqual(
      [
        'Authorization',
        'accept',
        'accept-encoding',
        'connection',
        'content-type',
        'host',
        'user-agent',
        'x-amzn-codewhisperer-optout',
        'x-amzn-kiro-attempt',
        'x-amzn-kiro-fallback',
        'x-amzn-kiro-origin',
        'x-amzn-kiro-profile',
      ].sort(),
    );
    expect(req.headers['user-agent']).toMatch(/^KiroCLI\//);
    expect(req.headers['x-amzn-kiro-profile']).toBe(ARN);
    expect(req.headers['x-amzn-codewhisperer-optout']).toBe('true');
    expect(req.headers['x-amzn-kiro-attempt']).toBe('1;max=3');
    expect(req.headers.accept).toBe(false);
    expect(req.body).toEqual({
      model: 'claude-opus-5.5',
      input: [{ role: 'user', content: 'hi' }],
      stream: true,
      origin: 'KIRO_CLI',
      profileArn: ARN,
      metadata: {
        'kiro:agent_mode': 'default-v2',
        'kiro:mode_identifier': 'default-v2',
        'kiro:conversation_id': 'sess_1',
        'kiro:root_conversation_id': 'sess_1',
        'kiro:agent_continuation_id': 'turn-1',
      },
    });
  });

  it('a subagent keeps its own agentMode while the mode identifier stays the main one', async () => {
    const { provider, sent } = makeProvider(CREATE_RESPONSE_FLAGS);
    await provider.callApi(conversation('general-task-execution'));
    expect(sent[0].body.metadata).toMatchObject({
      'kiro:agent_mode': 'general-task-execution',
      'kiro:mode_identifier': 'default-v2',
    });
  });

  it('default-v2 without CreateResponse: GAR with the mode swapped in header and body', async () => {
    const { provider, sent } = makeProvider({
      [featureConfigKey('vibe_to_default_v2_routing_enabled')]: true,
    });
    await provider.callApi(conversation());
    expect(sent[0].url).toBe(`${HOST}/`);
    expect(sent[0].headers['x-amzn-kiro-mode-identifier']).toBe('default-v2');
    expect(sent[0].body.agentMode).toBe('default-v2');
    // agentTaskType 不随模式变
    expect(sent[0].body.conversationState).toMatchObject({ agentTaskType: 'vibe' });
  });

  it('the main CreateResponse flag alone stays on GAR, because the default mode is default-v2', async () => {
    const { provider, sent } = makeProvider({
      [featureConfigKey('create_response_api')]: 'create_response',
    });
    await provider.callApi(conversation());
    expect(sent[0].url).toBe(`${HOST}/`);
    expect(sent[0].headers['x-amzn-kiro-mode-identifier']).toBe('default-v2');
  });

  it('an explicit false v2 flag switches the main session back to vibe, on both APIs', async () => {
    const gar = makeProvider({ [featureConfigKey('vibe_to_default_v2_routing_enabled')]: false });
    await gar.provider.callApi(conversation());
    expect(gar.sent[0].url).toBe(`${HOST}/`);
    expect(gar.sent[0].headers['x-amzn-kiro-mode-identifier']).toBe('vibe');
    expect(gar.sent[0].body.agentMode).toBe('vibe');

    // vibe 不算 auxiliary:主开关一个就够
    const cr = makeProvider({
      [featureConfigKey('create_response_api')]: 'create_response',
      [featureConfigKey('vibe_to_default_v2_routing_enabled')]: false,
    });
    await cr.provider.callApi(conversation());
    expect(cr.sent[0].url).toBe(`${HOST}/v1/responses`);
    expect(cr.sent[0].body.metadata).toMatchObject({
      'kiro:agent_mode': 'vibe',
      'kiro:mode_identifier': 'vibe',
    });
  });

  it('only the main session gets the switched mode: a subagent mode equal to the profile mode stays', async () => {
    const { provider, sent } = makeProvider({
      [featureConfigKey('vibe_to_default_v2_routing_enabled')]: true,
    });
    await provider.callApi(conversation('vibe'));
    expect(sent[0].body.agentMode).toBe('vibe');
    expect(sent[0].headers['x-amzn-kiro-mode-identifier']).toBe('default-v2');
  });

  it('asks for the feature flags once, in the KAS shape, and falls back to GAR when that fails', async () => {
    const ok = makeProvider(CREATE_RESPONSE_FLAGS);
    await ok.provider.callApi(conversation());
    await ok.provider.callApi(conversation());
    expect(ok.featureCalls).toHaveLength(1);
    const [req] = ok.featureCalls;
    expect(req.url).toBe(`${HOST}/`);
    expect(Object.keys(req.body)).toEqual(['origin', 'version', 'profileArn']);
    expect(req.headers['amz-sdk-request']).toBe('attempt=1; max=1');
    expect(req.headers).not.toHaveProperty('x-amzn-kiro-attempt');

    // 开关请求失败 = KAS 的默认:GAR + profile 的默认模式
    const failed = makeProvider(new Error('boom'));
    await failed.provider.callApi(conversation());
    expect(failed.sent[0].url).toBe(`${HOST}/`);
    expect(failed.sent[0].headers['x-amzn-kiro-mode-identifier']).toBe('default-v2');
  });

  it('CreateResponse errors reach the shared classifiers: bad signature is stripped and retried', async () => {
    const body = conversation();
    body.conversationState.history = [
      { kind: 'user', userInputMessage: user('q') },
      {
        kind: 'assistant',
        assistantResponseMessage: {
          content: 'a',
          reasoningContent: { reasoningText: { text: 't', signature: 'bad' } },
        },
      },
    ];
    const { provider, sent } = makeProvider(CREATE_RESPONSE_FLAGS, [
      {
        status: 400,
        data: JSON.stringify({
          error: {
            message: 'Invalid signature',
            type: 'invalid_request',
            code: 'kiro:thinking_signature_invalid',
          },
        }),
      },
    ]);
    await provider.callApi(body);
    const types = sent.map((s) => (s.body.input as { type?: string }[]).map((i) => i.type));
    expect(types).toEqual([
      [undefined, 'reasoning', undefined, undefined],
      [undefined, undefined, undefined],
    ]);
    expect(sent[1].headers['x-amzn-kiro-attempt']).toBe('2;max=3');
  });

  it('CreateResponse 403 naming the bearer token triggers one forced refresh', async () => {
    const { provider, sent, tokenManager } = makeProvider(CREATE_RESPONSE_FLAGS, [
      {
        status: 403,
        data: JSON.stringify({
          error: {
            message: 'The bearer token included in the request is invalid.',
            type: 'invalid_request',
            code: 'access_denied',
          },
        }),
      },
    ]);
    await provider.callApi(conversation());
    expect(sent).toHaveLength(2);
    expect(tokenManager.forceRefreshToken).toHaveBeenCalledTimes(1);
  });

  it('InvokeMCP: root path, no attribution / attempt header, profileArn in body, no flag lookup', async () => {
    const { provider, sent, featureCalls } = makeProvider();
    await provider.callMcp({ id: 'x', jsonrpc: '2.0', method: 'tools/call' });
    const [req] = sent;
    expect(req.url).toBe(`${HOST}/`);
    expect(req.headers['x-amz-target']).toBe('KiroRuntimeService.InvokeMCP');
    expect(req.headers).not.toHaveProperty('x-amzn-kiro-client-attribution');
    expect(req.headers).not.toHaveProperty('x-amzn-kiro-profile-arn');
    expect(req.headers).not.toHaveProperty('x-amzn-kiro-attempt');
    expect(req.headers['amz-sdk-request']).toBe('attempt=1; max=3');
    expect(req.body.profileArn).toBe(ARN);
    expect(featureCalls).toHaveLength(0);
  });

  it('ListAvailableModels: control-plane host, KAS target / key order, one call per nextToken page', async () => {
    const { provider, modelCalls, featureCalls } = makeProvider(
      {},
      [],
      [
        {
          data: {
            models: [{ modelId: 'claude-opus-5.5' }, { modelName: 'no id' }],
            nextToken: 'page-2',
          },
        },
        { data: { models: [{ modelId: 'gpt-5.6-sol' }], defaultModel: { modelId: 'auto' } } },
      ],
    );
    expect([...((await provider.availableModelIds()) ?? [])]).toEqual([
      'claude-opus-5.5',
      'gpt-5.6-sol',
    ]);
    await provider.availableModelIds();
    expect(modelCalls).toHaveLength(2);
    expect(featureCalls).toHaveLength(0);

    const [first, second] = modelCalls;
    expect(first.url).toBe('https://management.us-east-1.kiro.dev/');
    expect(first.headers.host).toBe('management.us-east-1.kiro.dev');
    expect(first.headers['x-amz-target']).toBe('KiroControlPlaneBearerService.ListAvailableModels');
    expect(first.headers['amz-sdk-request']).toBe('attempt=1; max=3');
    expect(first.headers).not.toHaveProperty('x-amzn-kiro-attempt');
    // 每页是一次独立的 SDK 调用
    expect(first.headers['amz-sdk-invocation-id']).not.toBe(
      second.headers['amz-sdk-invocation-id'],
    );
    expect(Object.keys(first.body)).toEqual(['origin', 'profileArn']);
    expect(second.body).toEqual({ origin: 'KIRO_CLI', nextToken: 'page-2', profileArn: ARN });
    expect(Object.keys(second.body)).toEqual(['origin', 'nextToken', 'profileArn']);
  });

  it('ListAvailableModels: stops after 10 pages; a failed lookup leaves the list undefined', async () => {
    const paged = makeProvider(
      {},
      [],
      [{ data: { models: [{ modelId: 'm' }], nextToken: 'more' } }],
    );
    expect([...((await paged.provider.availableModelIds()) ?? [])]).toEqual(['m']);
    expect(paged.modelCalls).toHaveLength(10);

    const denied = makeProvider({}, [], [{ status: 403, data: { message: 'denied' } }]);
    await expect(denied.provider.availableModelIds()).resolves.toBeUndefined();
  });

  it('a false header value keeps axios from sending its default accept / accept-encoding', async () => {
    let seen: http.IncomingHttpHeaders = {};
    const server = http.createServer((req, res) => {
      seen = req.headers;
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      await axios.post(`http://127.0.0.1:${port}/`, '{}', {
        headers: { accept: false, 'accept-encoding': false, 'content-type': 'application/json' },
      } as never);
      expect(seen).not.toHaveProperty('accept');
      expect(seen).not.toHaveProperty('accept-encoding');
    } finally {
      server.close();
    }
  });
});
