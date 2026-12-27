/**
 * 按账号缓存、后台刷新的上游查询;KAS 拉功能开关与模型列表同一套规则,只是时长不同:
 *   - 只有第一次查询(不论成败)要等,之后过期了先回旧值、在后台刷新;同时只有一次在飞;
 *   - 失败沿用旧值,`retryMs` 后再试,从未成功过为 undefined;
 *   - 换账号(identity = profileArn)丢掉旧值。
 */

export interface AccountCacheOptions<T> {
  /** 查一次上游,失败以抛错表示;`previous` 是当前值,可原样返回表示没变 */
  load: (previous: T | undefined) => Promise<T>;
  ttlMs: number;
  retryMs: number;
  onError: (error: unknown, hadPrevious: boolean) => void;
}

interface AccountState<T> {
  identity: string | undefined;
  value: T | undefined;
  /** 刷新进行中为 Infinity */
  nextRefreshAt: number;
  /** 第一次查询,不论成败;调用方只等它 */
  firstLookup: Promise<void> | undefined;
}

export class AccountCache<T> {
  private account: AccountState<T> | undefined;

  constructor(
    private readonly options: AccountCacheOptions<T>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(identity: string | undefined): Promise<T | undefined> {
    if (!this.account || this.account.identity !== identity) {
      this.account = { identity, value: undefined, nextRefreshAt: 0, firstLookup: undefined };
    }
    const { account } = this;
    if (this.now() >= account.nextRefreshAt) {
      const lookup = this.refresh(account);
      account.firstLookup ??= lookup;
    }
    await account.firstLookup;
    return account.value;
  }

  private async refresh(account: AccountState<T>): Promise<void> {
    account.nextRefreshAt = Number.POSITIVE_INFINITY;
    try {
      account.value = await this.options.load(account.value);
      account.nextRefreshAt = this.now() + this.options.ttlMs;
    } catch (e) {
      account.nextRefreshAt = this.now() + this.options.retryMs;
      this.options.onError(e, account.value !== undefined);
    }
  }
}
