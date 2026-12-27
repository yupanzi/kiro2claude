/** 文件路径工具。 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 展开 `~` / `~/` 前缀到 `$HOME`;不处理 `~user`。 */
export function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export interface FindUpwardsHit {
  /** 命中的祖先目录本身（`node_modules` 这类 marker 语义要这个） */
  dir: string;
  /** 命中的完整路径（命名资源语义要这个） */
  path: string;
}

export interface FindUpwardsResult {
  hit?: FindUpwardsHit;
  /** 按顺序探过的候选，找不到时进日志——缺了它，解析失败会被当成环境问题 */
  probed: string[];
}

/**
 * 从 `from`(含)逐级向上找第一个 `<祖先>/<target>` 存在的祖先,到文件系统根即止。
 *
 * 不能写死层数:到仓库根 / 镜像根的距离随布局变(镜像 `/app/dist/kiro/` 2 级,monorepo
 * `packages/core/{src,dist}/kiro/` 4 级),固定层数会在另一种布局静默失败。
 */
export function findUpwards(from: string, target: string): FindUpwardsResult {
  const probed: string[] = [];
  let dir = from;
  for (;;) {
    const candidate = path.join(dir, target);
    probed.push(candidate);
    if (fs.existsSync(candidate)) return { hit: { dir, path: candidate }, probed };
    const parent = path.dirname(dir);
    if (parent === dir) return { probed };
    dir = parent;
  }
}
