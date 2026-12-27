/**
 * Codex 的 standalone web search(`POST /openai/v1/alpha/search`)。
 *
 * Codex 默认拿不到能用的搜索工具(踩坑「Codex 侧的 web search」)。客户端打开 standalone search 后,
 * 模型看到 `web.run`,由 Codex 执行:它把命令 POST 到这里,把响应的 `output` 字符串原样交给模型。所以
 * 这里只是一个搜索端点,不进对话链路。
 *
 * wire:请求 `{id, model, input, commands, settings, max_output_tokens}`,
 * `commands.search_query` 是 `[{q, domains?}]`,另有 `open` / `click` / `find` 等命令;响应只认
 * `{output: string}`,非 2xx 的状态与 body 原样作为工具结果交给模型。
 *
 * 上游 MCP 只有 `web_search(query)`,所以只执行 `search_query`(每条查询一次 MCP 调用,同 kiro-cli
 * 一条 `remote_web_search` 一次),其余命令在 `output` 里说明不可用。失败语义同 Messages 的搜索:全部
 * 失败按上游错误映射成 HTTP 错误,部分失败逐条在 `output` 里说明。
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { mapModel } from '../claude/converter.js';
import type { PostMessagesDeps } from '../claude/handlers.js';
import { formatPageAgeUTC, searchWeb, type WebSearchResults } from '../claude/websearch.js';
import { getLogger } from '../shared/logger.js';
import { mapProviderErrorOpenAi } from './error-mapper.js';
import { createOpenAiError } from './types.js';

/** 一次请求最多执行的查询数(Codex 的工具说明要求模型每次最多 4 条)。 */
const MAX_QUERIES = 4;

/** 上游 MCP `web_search` 的查询长度上限(超了是 ValidationException)。 */
const MAX_QUERY_CHARS = 200;

/** 不产生动作的字段:不算「不支持的命令」。 */
const PASSIVE_COMMANDS = new Set(['search_query', 'response_length']);

interface SearchQueryCommand {
  q?: unknown;
  domains?: unknown;
}

interface StandaloneSearchRequest {
  model?: unknown;
  commands?: Record<string, unknown>;
}

/** `domains` 折成 `site:`;按码点截到上游上限,不劈开代理对。 */
export function buildSearchQuery(command: SearchQueryCommand): string | undefined {
  if (typeof command?.q !== 'string' || !command.q.trim()) return undefined;
  const domains = Array.isArray(command.domains)
    ? command.domains.filter((d): d is string => typeof d === 'string' && /^[\w.-]+$/.test(d))
    : [];
  const site =
    domains.length === 0
      ? ''
      : domains.length === 1
        ? `site:${domains[0]} `
        : `(${domains.map((d) => `site:${d}`).join(' OR ')}) `;
  // 先按 UTF-16 粗截再按码点精截:N 个码点最多 2N 个码元,结果相同,不必把超长输入整个展开
  return [...`${site}${command.q.trim()}`.slice(0, MAX_QUERY_CHARS * 2)]
    .slice(0, MAX_QUERY_CHARS)
    .join('');
}

/** 一条查询的结果。snippet 全文照录:这段文本是结果进入模型上下文的唯一通道。 */
function renderSearchResults(query: string, results: WebSearchResults): string {
  if (results.results.length === 0) return `Search results for "${query}": no results.`;
  const lines = [`Search results for "${query}":`];
  results.results.forEach((r, i) => {
    lines.push('', `${i + 1}. ${r.title}`, `   URL: ${r.url}`);
    const published = r.publishedDate ? formatPageAgeUTC(r.publishedDate) : null;
    if (published) lines.push(`   Published: ${published}`);
    if (r.snippet) lines.push(`   ${r.snippet}`);
  });
  return lines.join('\n');
}

export function createPostStandaloneSearch(deps: Pick<PostMessagesDeps, 'kiroProvider'>) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const body = request.body as StandaloneSearchRequest | undefined;
    const commands = body?.commands;
    if (!commands || typeof commands !== 'object') {
      reply.status(400).send(createOpenAiError('commands is required', 'invalid_request_error'));
      return;
    }
    const model = typeof body.model === 'string' ? body.model : '';
    if (model && !mapModel(model)) {
      reply
        .status(400)
        .send(createOpenAiError(`Model not supported: ${model}`, 'invalid_request_error'));
      return;
    }

    const requested = Array.isArray(commands.search_query)
      ? (commands.search_query as SearchQueryCommand[])
      : [];
    const queries = requested
      .map(buildSearchQuery)
      .filter((q): q is string => q !== undefined)
      .slice(0, MAX_QUERIES);
    const unsupported = Object.entries(commands)
      .filter(([name, value]) => !PASSIVE_COMMANDS.has(name) && value != null)
      .map(([name]) => name);
    if (queries.length === 0 && unsupported.length === 0) {
      reply
        .status(400)
        .send(createOpenAiError('commands.search_query is required', 'invalid_request_error'));
      return;
    }

    const started = Date.now();
    const settled = await Promise.allSettled(
      queries.map((q) => searchWeb(deps.kiroProvider, q, model)),
    );
    const failures = settled.filter((s) => s.status === 'rejected');
    const firstFailure = failures[0];
    const log = getLogger();
    const logFields = {
      msg: 'standalone web search',
      query_count: queries.length,
      failed_count: failures.length,
      unsupported_commands: unsupported,
      duration_ms: Date.now() - started,
    };
    if (firstFailure && failures.length === queries.length && unsupported.length === 0) {
      log.warn({ ...logFields, error: String(firstFailure.reason) });
      mapProviderErrorOpenAi(firstFailure.reason, reply);
      return;
    }
    log.info(logFields);

    const sections = settled.map((s, i) =>
      s.status === 'fulfilled'
        ? renderSearchResults(queries[i] as string, s.value)
        : `Search for "${queries[i]}" failed: the service could not complete the search.`,
    );
    if (requested.length > MAX_QUERIES) {
      sections.push(`Only the first ${MAX_QUERIES} queries were run.`);
    }
    if (unsupported.length > 0) {
      sections.push(
        `Not available in this service: ${unsupported.join(', ')}. Only search_query is supported; ` +
          'to read a page, fetch its URL with a shell command.',
      );
    }
    reply.send({ output: sections.join('\n\n') });
  };
}
