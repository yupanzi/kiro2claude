/**
 * kiro2claude 主入口:加载配置和凭据(环境变量),启动 Fastify,挂载各路由。
 *
 * 只支持 kiro-cli device code authentication(Builder ID 或 IAM Identity Center,
 * 见 <https://kiro.dev/docs/cli/authentication/>)。
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertApiVersion,
  type PluginContext,
  type UsageLimitsProvider,
} from '@kiro2claude/plugin-api';
import Fastify from 'fastify';
import { initGptContextWindow } from './claude/converter.js';
import { runStartupAutoCapture } from './kiro/auto-capture.js';
import { runBootstrapLogin } from './kiro/bootstrap-login.js';
import { verifyInstalledKiroCliVersion } from './kiro/cli-version.js';
import { kiroCliWhoamiJson } from './kiro/cli-whoami.js';
import { loadCredentialsFromEnv } from './kiro/credentials-loader.js';
import { KiroProvider } from './kiro/provider.js';
import { SingleTokenManager } from './kiro/token-manager.js';
import { sharedFor, summarizeUsageLimits, USAGE_LIMITS_SHARE_MS } from './kiro/usage-snapshot.js';
import { loadConfigFromEnv } from './model/config.js';
import { DEFAULT_GPT_CONTEXT_WINDOW } from './model/schemas/config-schema.js';
import { CapabilityRegistry, discoverPlugins, HookBus } from './plugin-host/index.js';
import { registerClaudeRoutes } from './routes/claude.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerKiroRoutes } from './routes/kiro.js';
import { registerOpenAiRoutes } from './routes/openai.js';
import { getLogger, logger } from './shared/logger.js';
import { findUpwards } from './shared/paths.js';
import {
  generateReqId,
  getRequestContext,
  requestContextStorage,
} from './shared/request-context.js';
import { initCountTokensConfig } from './token.js';

/**
 * Resolve the directory whose `node_modules/` holds the plugin packages
 * (first-party plugins resolve exactly like third-party ones).
 *
 * Anchored on this module's location, never cwd (cwd is user-mountable, container
 * WORKDIR=/data); depth differs per layout, so walk up via shared/paths.ts.
 * `KIRO2CLAUDE_PLUGIN_ROOT` overrides; the cwd path is a fallback for test envs
 * without import.meta.url.
 */
function resolvePluginRoot(pluginRoot: string | undefined): string {
  if (pluginRoot) {
    return path.resolve(pluginRoot);
  }
  try {
    const from = path.dirname(fileURLToPath(import.meta.url));
    // marker semantics: we want the ancestor that HOLDS node_modules, not the path to it
    const { hit } = findUpwards(from, 'node_modules');
    if (hit) return hit.dir;
  } catch {
    // import.meta.url unavailable in some test environments — fall through.
  }
  return path.resolve(process.cwd(), '..', '..');
}

async function main(): Promise<void> {
  let config: ReturnType<typeof loadConfigFromEnv>;
  try {
    config = loadConfigFromEnv();
  } catch (e) {
    logger.error(`加载配置失败: ${(e as Error).message}`);
    process.exit(1);
  }
  // GPT-5.6 context window(contextUsagePercentage → input_tokens 的乘数)在 config 就绪时落定;
  // 只在偏离默认时告警。
  initGptContextWindow(config.gptContextWindow);
  if (config.gptContextWindow !== DEFAULT_GPT_CONTEXT_WINDOW) {
    logger.warn(
      `GPT-5.6 context window 覆盖为 ${config.gptContextWindow}(默认 ${DEFAULT_GPT_CONTEXT_WINDOW})`,
    );
  }

  // 首次启动 bootstrap:SQLite DB 不存在且设了 KIRO2CLAUDE_LOGIN_START_URL 时,
  // spawn `kiro-cli login --use-device-flow` 完成 device code 认证。
  if (config.sqliteDbPath && config.loginStartUrl) {
    const bootstrap = await runBootstrapLogin({
      sqliteDbPath: config.sqliteDbPath,
      bin: config.kiroCliBin ?? 'kiro-cli',
      startUrl: config.loginStartUrl,
      region: config.loginRegion ?? config.region,
      license: config.loginLicense,
      timeoutMs: config.loginTimeoutMs,
    });
    if (bootstrap.status === 'failed') {
      logger.error(`bootstrap-login 失败，无法继续启动: ${bootstrap.message}`);
      process.exit(1);
    }
    logger.info(`bootstrap-login: ${bootstrap.message}`);
  }

  let loaded: ReturnType<typeof loadCredentialsFromEnv>;
  try {
    loaded = loadCredentialsFromEnv();
  } catch (e) {
    logger.error(`加载凭据失败: ${(e as Error).message}`);
    process.exit(1);
  }

  const apiKey = config.apiKey;

  let tokenManager: SingleTokenManager;
  try {
    tokenManager = new SingleTokenManager(config, loaded.credentials, loaded.source);
  } catch (e) {
    logger.error(`创建 Token 管理器失败: ${(e as Error).message}`);
    process.exit(1);
  }

  const kiroProvider = new KiroProvider(tokenManager);

  // 启动期 auto-capture(仅 KIRO2CLAUDE_AUTO_CAPTURE_PROFILE=true)
  const autoCapture = runStartupAutoCapture({
    enabled: config.autoCaptureProfile,
    kiroCliBin: config.kiroCliBin,
  });
  if (autoCapture.status === 'success') {
    logger.info(`auto-capture: ${autoCapture.message} -> ${autoCapture.profilePath}`);
  } else if (autoCapture.status === 'failed') {
    logger.warn(`auto-capture 失败，继续使用仓库 fixture / 内置 fallback: ${autoCapture.message}`);
  }

  // 本机 kiro-cli 版本校验。期望版本 = fixtures/kiro-cli-profile.json 的 kiroCliVersion。
  // 不一致默认 warn;KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 则 error + exit。
  // missing 只在需要本机二进制的路径(auto-capture / bootstrap-login)告警。
  // expected-unknown(fixture 未加载)默认 warn,严格模式也 fail:无法校验即不通过。
  const versionCheck = verifyInstalledKiroCliVersion({ bin: config.kiroCliBin });
  const needsCli = Boolean(config.autoCaptureProfile || config.loginStartUrl);
  switch (versionCheck.status) {
    case 'ok':
      logger.info(`kiro-cli 版本校验通过: ${versionCheck.actual}`);
      break;
    case 'missing':
      if (needsCli) {
        const msg =
          `本机找不到 kiro-cli (bin=${versionCheck.bin})，` +
          `但 auto-capture/bootstrap-login 需要它（期望版本 ${versionCheck.expected}）`;
        if (config.requireCliVersion) {
          logger.error(`${msg}，KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 阻断启动`);
          process.exit(1);
        }
        logger.warn(msg);
      }
      break;
    case 'mismatch': {
      const msg =
        `本机 kiro-cli ${versionCheck.actual} 与期望 ${versionCheck.expected} 不一致 ` +
        `(参见 fixtures/kiro-cli-profile.json)`;
      if (config.requireCliVersion) {
        logger.error(`${msg}，KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 阻断启动`);
        process.exit(1);
      }
      logger.warn(msg);
      break;
    }
    case 'expected-unknown': {
      const msg =
        `kiro-cli 期望版本未知 (fixture 未加载，FALLBACK_PROFILE 返回 'unknown')，` +
        `无法做版本校验`;
      if (config.requireCliVersion) {
        logger.error(`${msg}，KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 阻断启动`);
        process.exit(1);
      }
      logger.warn(msg);
      break;
    }
  }

  // 启动自检:refresh_token 的服务端 TTL 对客户端不可见,只能实际 refresh 一次才知道死活,
  // 启动时做一次把 token 失效提前暴露。失败只 warn,后续请求仍走 lazy refresh。
  try {
    await tokenManager.acquireContext();
    logger.info('启动自检完成：凭据就绪');
  } catch (e) {
    logger.warn(
      `启动自检未能获取可用凭据：${(e as Error).message}。将依赖请求到来时的 lazy refresh。`,
    );
  }

  // 账号可用的模型列表:同 kiro-cli 会话启动时就拉一次,不阻塞启动(失败只影响 `/models`)。
  void kiroProvider.availableModelIds();

  // plugin host 基础设施;插件在下方 discovery 阶段注册。
  const hookBus = new HookBus();
  const capabilities = new CapabilityRegistry();

  // 'usage-limits' capability:插件经 ctx.getCapability 取,不依赖 kiro-specific 的 SingleTokenManager。
  // 启动时 metering 与 derived 先后来取,共用一次上游调用(`sharedFor`)。
  let loggedSubscription: string | undefined;
  const usageLimitsProvider: UsageLimitsProvider = {
    getUsageLimits: sharedFor(USAGE_LIMITS_SHARE_MS, async () => {
      const snapshot = summarizeUsageLimits(await tokenManager.getUsageLimits());
      const sub = snapshot.subscription;
      const key = JSON.stringify(sub);
      // 订阅变了才记:账号按人订阅还是共享额度池,运维从这一行看
      if (sub && key !== loggedSubscription) {
        loggedSubscription = key;
        logger.info({
          msg: 'upstream subscription resolved',
          subscription_kind: sub.kind,
          subscription_title: sub.title,
          subscription_type: sub.type,
          usage_limit: snapshot.limit,
          overage_enabled: sub.overageEnabled,
        });
      }
      return snapshot;
    }),
  };
  capabilities.register('usage-limits', usageLimitsProvider);

  initCountTokensConfig({
    apiUrl: config.countTokensApiUrl,
    apiKey: config.countTokensApiKey,
    authType: config.countTokensAuthType,
  });

  // `forceCloseConnections: 'idle'`:关闭时只断 idle keep-alive,active 请求自然完成
  // (`true` 会切断长流,`false` 会让 app.close 被空闲连接卡住)。
  // `disableRequestLogging: true`:每请求只留下方 onResponse 那一行(带 reqId / duration_ms),
  // 见 PITFALLS「日志四条守卫的理由」。
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: 50 * 1024 * 1024, // 50 MB
    forceCloseConnections: 'idle',
    disableRequestLogging: true,
  });

  // 请求级上下文:生成 reqId、包裹 AsyncLocalStorage、记录请求完成日志
  app.addHook('onRequest', (request, reply, done) => {
    const reqId = (request.headers['x-request-id'] as string) || generateReqId();
    reply.header('x-request-id', reqId);
    requestContextStorage.run({ reqId, startTime: Date.now() }, done);
  });

  app.addHook('onResponse', (request, reply, done) => {
    const ctx = getRequestContext();
    if (ctx) {
      const duration = Date.now() - ctx.startTime;
      // 内置请求日志已关,method/url 在这里补齐。
      getLogger().info({
        msg: 'request completed',
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        duration_ms: duration,
      });
    }
    done();
  });

  // 路由:每组独立 `fastify.register` 作用域,prefix / preHandler 集中在这里定义(index.ts 是
  // URL 路径的唯一索引);作用域内 preHandler 互不影响,health 无鉴权。
  await app.register(registerHealthRoutes);

  // Claude / OpenAI 路由共用同一套 deps,避免漂移。
  const claudeRouteDeps = {
    apiKey,
    kiroProvider,
    identityOverride: config.identityOverride,
    rejectUnsupportedDocuments: config.rejectUnsupportedDocuments,
    toolDescriptionMaxLen: config.toolDescriptionMaxLen,
    abortUpstreamOnDisconnect: config.abortUpstreamOnDisconnect,
    emptyStreamRetries: config.emptyStreamRetries,
    captureEmptyDir: config.captureEmptyDir,
    toolCallTextRescue: config.toolCallTextRescue,
    hookBus,
  };

  // 完整 wire 端点：usage 含 plugin 注入的扩展（如 `usage.kiro_metering`）。
  await app.register(
    async (instance) => {
      await registerClaudeRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/claude/v1' },
  );

  // 「去泄漏」镜像:preHandler 打 `stripPluginUsage` 标记,usage 不带 plugin 扩展(`kiro_*`);
  // 计量照常累计,只是不上 wire。
  await app.register(
    async (instance) => {
      instance.addHook('preHandler', (_request, _reply, done) => {
        const ctx = getRequestContext();
        if (ctx) ctx.stripPluginUsage = true;
        done();
      });
      await registerClaudeRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/api/claude/v1' },
  );

  // OpenAI 兼容端点,与 Claude 同构:`/openai/v1` 完整 usage,`/api/openai/v1` 去泄漏镜像。
  await app.register(
    async (instance) => {
      await registerOpenAiRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/openai/v1' },
  );

  await app.register(
    async (instance) => {
      instance.addHook('preHandler', (_request, _reply, done) => {
        const ctx = getRequestContext();
        if (ctx) ctx.stripPluginUsage = true;
        done();
      });
      await registerOpenAiRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/api/openai/v1' },
  );

  await app.register(
    async (instance) => {
      await registerKiroRoutes(instance, {
        apiKey,
        tokenManager,
        cli: {
          kasPassthrough: (operation, body) => kiroProvider.kasPassthrough(operation, body),
          whoami: () => kiroCliWhoamiJson(config.kiroCliBin),
        },
      });
    },
    { prefix: '/kiro' },
  );

  // Plugin discovery: node_modules packages with keyword 'kiro2claude-plugin'.
  // Failures are isolated; the host boots with the remaining plugins.
  const repoRoot = resolvePluginRoot(config.pluginRoot);
  // Shared plugin context; only `registerHook` is bound per plugin (hook bus keys by plugin name).
  const pluginCtxBase: Omit<PluginContext, 'registerHook'> = {
    // Cast: core uses pino's Logger type; plugin-api declares FastifyBaseLogger (no pino leakage).
    app: app as unknown as PluginContext['app'],
    logger: getLogger() as unknown as PluginContext['logger'],
    env: process.env,
    apiKey,
    getCapability: <T>(name: string) => capabilities.get<T>(name),
  };
  try {
    const discovered = await discoverPlugins({
      nodeModulesRoot: path.join(repoRoot, 'node_modules'),
      logger: pluginCtxBase.logger,
    });
    for (const { plugin } of discovered) {
      const scopedCtx: PluginContext = {
        ...pluginCtxBase,
        registerHook: {
          onUsageFinish: (handler) => hookBus.registerUsageFinish(plugin.name, handler),
        },
      };
      try {
        // apiVersion 不兼容则抛错 → 下方 catch 跳过该 plugin 并 warn(loader 只校验是字符串)。
        assertApiVersion(plugin);
        await plugin.register(scopedCtx);
        getLogger().info({ plugin: plugin.name, version: plugin.version }, 'plugin registered');
      } catch (err) {
        getLogger().warn(
          { plugin: plugin.name, err: err instanceof Error ? err.message : String(err) },
          'plugin registration failed',
        );
      }
    }
    if (discovered.length === 0) {
      getLogger().info('no plugins discovered — running with bare core');
    }
  } catch (err) {
    getLogger().error(
      { err: err instanceof Error ? err.message : String(err) },
      'plugin discovery failed — running with bare core',
    );
  }

  const addr = `${config.host}:${config.port}`;
  const maskedKey = `${apiKey.slice(0, Math.floor(apiKey.length / 2))}***`;

  logger.info(`启动 Claude API 端点: ${addr}`);
  logger.info(`API Key: ${maskedKey}`);

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (e) {
    logger.error(`服务器启动失败: ${(e as Error).message}`);
    process.exit(1);
  }

  // `listen` 之后 register 队列已排空,路由树完整。
  const routeTree = app.printRoutes({ commonPrefix: false });
  logger.info('可用路由:');
  for (const line of routeTree.split('\n')) {
    if (line.length > 0) logger.info(`  ${line}`);
  }

  const shutdown = async () => {
    logger.info('正在关闭服务器...');
    try {
      await app.close();
    } catch (e) {
      logger.error(`关闭服务器失败: ${(e as Error).message}`);
    }
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// 全局异常兜底:
// `unhandledRejection` 不 exit:单次异步泄漏比整个进程崩掉温和,记日志即可。
// `uncaughtException` 必须 exit:进程状态已不可推理,交给 Docker/systemd 重启。
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandledRejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaughtException');
  process.exit(1);
});

main().catch((e) => {
  logger.error({ err: e }, '致命错误');
  process.exit(1);
});
