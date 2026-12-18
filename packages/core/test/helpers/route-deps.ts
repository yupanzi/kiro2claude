/**
 * 路由依赖的测试默认值:每项取「没给时」的运行期行为(转换层的 `?? false`、handler 的默认参数、
 * converter 的 description 上限默认值),用例只写它关心的那几项。
 */

import { HookBus } from '../../src/plugin-host/index.js';
import type { ClaudeRoutesDeps } from '../../src/routes/claude.js';

export function routeDeps(
  deps: Pick<ClaudeRoutesDeps, 'apiKey' | 'kiroProvider'> & Partial<ClaudeRoutesDeps>,
): ClaudeRoutesDeps {
  return {
    identityOverride: false,
    rejectUnsupportedDocuments: false,
    toolDescriptionMaxLen: 32_768,
    abortUpstreamOnDisconnect: false,
    emptyStreamRetries: 0,
    toolCallTextRescue: false,
    hookBus: new HookBus(),
    ...deps,
  };
}
