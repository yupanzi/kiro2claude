/**
 * 账号此刻能用的上游模型:KAS 会话启动时调控制面 `ListAvailableModels`,网关拉同一份列表,`/models`
 * 只列网关目录与它的交集(请求侧不看它,不在表里的模型照常交给上游判)。
 *
 * 刷新规则同 KAS 的模型目录(`AccountCache`):缓存 5 分钟,失败 30 秒后再试;空列表按失败处理,
 * 不拿它清空目录。
 */

import { getLogger } from '../shared/logger.js';
import { AccountCache } from './account-cache.js';

const TTL_MS = 5 * 60_000;
const RETRY_AFTER_FAILURE_MS = 30_000;

/** `fetchModelIds` 拉一次完整列表(含翻页),失败以抛错表示。 */
export function availableModelsCache(
  fetchModelIds: () => Promise<readonly string[]>,
  now: () => number = Date.now,
): AccountCache<ReadonlySet<string>> {
  return new AccountCache(
    {
      load: async (previous) => {
        const ids = new Set(await fetchModelIds());
        if (ids.size === 0) throw new Error('empty model list');
        if (previous && sameMembers(previous, ids)) return previous;
        // 列表变了才记:上游新增而网关没登记的模型从这里发现
        getLogger().info({ msg: 'upstream available models resolved', model_ids: [...ids] });
        return ids;
      },
      ttlMs: TTL_MS,
      retryMs: RETRY_AFTER_FAILURE_MS,
      onError: (e, hadPrevious) =>
        getLogger().warn({
          msg: 'upstream available models unavailable, keeping previous list',
          had_previous: hadPrevious,
          error: String(e),
        }),
    },
    now,
  );
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}
