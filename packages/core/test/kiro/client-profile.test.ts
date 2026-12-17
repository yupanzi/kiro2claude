import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  _resetKiroClientProfileCacheForTesting,
  getKiroClientProfile,
  renderRequestHeaders,
  type UpstreamOperation,
} from '../../src/kiro/client-profile.js';

/**
 * client-profile 加载并缓存捕获脚本产出的 kiro-cli 请求画像,按上游操作各存一份静态头。测试覆盖:
 *   1. 默认(仓库 fixture)下的 3.x 形态,以及它与内置快照不漂移
 *   2. UA 模板占位的渲染
 *   3. `KIRO2CLAUDE_CLIENT_PROFILE_PATH` 指向自定义 JSON;旧脚本的 fixture 回退到内置快照
 *   4. optout 隐私约束与缓存语义
 */

const kiroOsToken = (): string =>
  process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';

const KAS_OPERATIONS: UpstreamOperation[] = [
  'createResponse',
  'generateAssistantResponse',
  'invokeMcp',
  'getFeatureConfiguration',
  'listAvailableModels',
];
const CONVERSATION_OPERATIONS: UpstreamOperation[] = [
  'createResponse',
  'generateAssistantResponse',
  'invokeMcp',
];

describe('getKiroClientProfile', () => {
  const originalEnv = process.env.KIRO2CLAUDE_CLIENT_PROFILE_PATH;

  beforeEach(() => {
    _resetKiroClientProfileCacheForTesting();
    delete process.env.KIRO2CLAUDE_CLIENT_PROFILE_PATH;
  });

  afterEach(() => {
    _resetKiroClientProfileCacheForTesting();
    if (originalEnv === undefined) {
      delete process.env.KIRO2CLAUDE_CLIENT_PROFILE_PATH;
    } else {
      process.env.KIRO2CLAUDE_CLIENT_PROFILE_PATH = originalEnv;
    }
  });

  function withProfileFile(payload: unknown, run: () => void): void {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-cli-profile-test-'));
    const fixturePath = path.join(tmpDir, 'profile.json');
    try {
      fs.writeFileSync(fixturePath, JSON.stringify(payload));
      process.env.KIRO2CLAUDE_CLIENT_PROFILE_PATH = fixturePath;
      run();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('returns the kiro-cli 3.x wire shape per operation', () => {
    const profile = getKiroClientProfile();
    expect(profile.mode).toBe('kiro-cli');
    expect(profile.kiroCliVersion).toMatch(/^\d+\.\d+\.\d+$/);

    // 交互会话的身份;非交互会话是 AI_EDITOR + 归因头 unrecognized
    expect(profile.kas.body).toEqual({
      origin: 'KIRO_CLI',
      agentMode: 'vibe',
      subagentAgentMode: 'general-task-execution',
      agentTaskType: 'vibe',
      chatTriggerType: 'MANUAL',
    });

    const { requests } = profile;
    expect(requests.createResponse.urlPath).toBe('/v1/responses');
    expect(requests.createResponse.headers).not.toHaveProperty('x-amz-target');
    expect(requests.createResponse.headers['x-amzn-kiro-origin']).toBe('KIRO_CLI');
    const targets = Object.fromEntries(
      Object.entries(requests).map(([op, r]) => [op, r.headers['x-amz-target']]),
    );
    expect(targets).toEqual({
      createResponse: undefined,
      generateAssistantResponse: 'KiroRuntimeService.GenerateAssistantResponse',
      invokeMcp: 'KiroRuntimeService.InvokeMCP',
      getFeatureConfiguration: 'KiroRuntimeService.GetFeatureConfiguration',
      listAvailableModels: 'KiroControlPlaneBearerService.ListAvailableModels',
      getUsageLimits: 'AmazonCodeWhispererService.GetUsageLimits',
    });

    // 归因头只有 GAR 带;KAS 不发 accept
    expect(requests.generateAssistantResponse.headers['x-amzn-kiro-client-attribution']).toBe(
      'kiro-cli',
    );
    expect(requests.invokeMcp.headers).not.toHaveProperty('x-amzn-kiro-client-attribution');
    for (const op of KAS_OPERATIONS) expect(requests[op].headers, op).not.toHaveProperty('accept');
  });

  it('per-request headers never enter the static profile', () => {
    const { requests } = getKiroClientProfile();
    for (const [op, { headers }] of Object.entries(requests)) {
      for (const name of Object.keys(headers)) {
        expect(name, op).not.toMatch(
          /^(authorization|host|content-length|amz-sdk-|x-amzn-kiro-(attempt|profile|mode-identifier))/i,
        );
      }
    }
  });

  it('renders KAS UAs with Node-style platform tokens and the interactive client tag', () => {
    const profile = getKiroClientProfile();
    for (const op of KAS_OPERATIONS) {
      const ua = renderRequestHeaders(profile, op)['user-agent'];
      expect(ua, op).not.toMatch(/\{/);
      expect(ua, op).toMatch(new RegExp(`KiroCLI/\\S+[ -]KAS/\\S+[ -]os/${process.platform}\\b`));
      expect(ua, op).toMatch(/ acp-client\/kiro-cli$/);
      // CreateResponse 不经 AWS SDK,UA 只有客户端标识
      if (op === 'createResponse') expect(ua).toMatch(/^KiroCLI\//);
      else expect(ua, op).toContain(`os/${process.platform}#${os.release()}`);
    }
  });

  it('renders the Rust shell UA for GetUsageLimits', () => {
    const headers = renderRequestHeaders(getKiroClientProfile(), 'getUsageLimits');
    expect(headers['user-agent']).toMatch(/^aws-sdk-rust\//);
    expect(headers['user-agent']).toContain('api/codewhispererruntime/');
    expect(headers['user-agent']).toContain(`os/${kiroOsToken()} `);
    expect(headers['x-amz-user-agent']).not.toMatch(/\{/);
  });

  it('loads a custom profile, templating concrete platform tokens', () => {
    withProfileFile(
      {
        kiroCliVersion: 'test-9.9.9',
        kas: { body: { origin: 'TEST_ORIGIN', agentMode: 'test-mode' } },
        requests: {
          generateAssistantResponse: {
            urlPath: '/custom',
            headers: {
              'x-amz-target': 'Custom.GenerateAssistantResponse',
              'user-agent': 'custom-js/1.0 os/darwin#25.6.0 KiroCLI/9 os/darwin md/x',
              'x-amz-user-agent': 'KiroCLI/9-os/darwin-md/x',
            },
          },
          getUsageLimits: {
            urlPath: '/',
            headers: { 'user-agent': 'aws-sdk-rust/1.0 os/macos x' },
          },
        },
      },
      () => {
        const profile = getKiroClientProfile();
        expect(profile.kiroCliVersion).toBe('test-9.9.9');
        expect(profile.kas.body.origin).toBe('TEST_ORIGIN');
        expect(profile.kas.body.agentMode).toBe('test-mode');
        // 没写的字段取内置快照
        expect(profile.kas.body.subagentAgentMode).toBe('general-task-execution');

        const gar = profile.requests.generateAssistantResponse;
        expect(gar.urlPath).toBe('/custom');
        expect(gar.headers['user-agent']).toBe(
          'custom-js/1.0 os/{jsOs} KiroCLI/9 os/{platform} md/x',
        );
        expect(gar.headers['x-amz-user-agent']).toBe('KiroCLI/9-os/{platform}-md/x');
        // 一个操作整份取自 fixture,不和内置快照拼
        expect(gar.headers).not.toHaveProperty('x-amzn-kiro-client-attribution');
        expect(renderRequestHeaders(profile, 'generateAssistantResponse')['user-agent']).toBe(
          `custom-js/1.0 os/${process.platform}#${os.release()} KiroCLI/9 os/${process.platform} md/x`,
        );
        expect(renderRequestHeaders(profile, 'getUsageLimits')['user-agent']).toBe(
          `aws-sdk-rust/1.0 os/${kiroOsToken()} x`,
        );
        // fixture 里没有的操作整份取内置快照
        expect(profile.requests.invokeMcp.headers['x-amz-target']).toBe(
          'KiroRuntimeService.InvokeMCP',
        );
      },
    );
  });

  it('falls back to the built-in snapshot for a fixture written by an older script', () => {
    withProfileFile(
      {
        kiroCliVersion: '2.34.0',
        kas: {
          userAgent: 'aws-sdk-js/1.0.0 KiroCLI/2.34.0',
          amzTargets: { generateAssistantResponse: 'Old.GenerateAssistantResponse' },
          body: { origin: 'KIRO_CLI' },
        },
        shell: { userAgent: 'aws-sdk-rust/1.3.15 api/{service}/x os/{os}' },
      },
      () => {
        const profile = getKiroClientProfile();
        expect(profile.kiroCliVersion).toBe('unknown');
        expect(profile.requests.generateAssistantResponse.headers['x-amz-target']).toBe(
          'KiroRuntimeService.GenerateAssistantResponse',
        );
        expect(profile.requests.createResponse.urlPath).toBe('/v1/responses');
      },
    );
  });

  it('the fallback snapshot carries the same headers as the repo fixture', () => {
    const fixture = getKiroClientProfile();
    _resetKiroClientProfileCacheForTesting();
    process.env.KIRO2CLAUDE_CLIENT_PROFILE_PATH = '/nonexistent/profile.json';
    const fallback = getKiroClientProfile();
    expect(fallback.kiroCliVersion).toBe('unknown');
    for (const op of Object.keys(fixture.requests) as UpstreamOperation[]) {
      // 快照可以比 fixture 旧(版本号不同),但头的集合、路径、target 不该漂
      expect(Object.keys(fallback.requests[op].headers).sort(), op).toEqual(
        Object.keys(fixture.requests[op].headers).sort(),
      );
      expect(fallback.requests[op].urlPath, op).toBe(fixture.requests[op].urlPath);
      expect(fallback.requests[op].headers['x-amz-target'], op).toBe(
        fixture.requests[op].headers['x-amz-target'],
      );
    }
  });

  it('forces the opt-out header on everything that carries conversation content', () => {
    const requests = Object.fromEntries(
      [...CONVERSATION_OPERATIONS, 'getUsageLimits'].map((op) => [
        op,
        { urlPath: '/', headers: { 'x-amzn-codewhisperer-optout': 'false' } },
      ]),
    );
    withProfileFile({ requests }, () => {
      const profile = getKiroClientProfile();
      for (const op of Object.keys(requests) as UpstreamOperation[]) {
        expect(profile.requests[op].headers['x-amzn-codewhisperer-optout'], op).toBe('true');
      }
    });
  });

  it('caches the profile across calls', () => {
    const a = getKiroClientProfile();
    const b = getKiroClientProfile();
    expect(a).toBe(b);
  });
});
