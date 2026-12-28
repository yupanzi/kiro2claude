/**
 * 上游 `GetUsageLimits` 的响应,由 `getUsageLimits()`(`token-manager.ts`)消费,原样透传给
 * `GET /kiro/usage`,服务端不加工字段。只声明了用到的字段;未声明的字段在 `as` 断言下照样留在
 * JSON 里传回客户端,TypeScript 侧要用时再补进声明。
 *
 * ## 已知完整响应结构(实测抓取,KIRO POWER 订阅)
 *
 * ```json
 * {
 *   "daysUntilReset": 0,
 *   "limits": [],
 *   "nextDateReset": 1777593600,
 *   "overageConfiguration": {
 *     "overageLimit": null,
 *     "overageStatus": "DISABLED"          // "DISABLED" | "ENABLED"
 *   },
 *   "subscriptionInfo": {
 *     "overageCapability": "OVERAGE_CAPABLE",
 *     "subscriptionManagementTarget": "MANAGE",
 *     "subscriptionTitle": "KIRO POWER",   // 展示名：KIRO FREE / KIRO POWER / ...
 *     "type": "Q_DEVELOPER_STANDALONE_POWER", // 机读 SKU
 *     "upgradeCapability": "UPGRADE_INCAPABLE"
 *   },
 *   "totalUsage": null,
 *   "usageBreakdown": null,
 *   "usageBreakdownList": [
 *     {
 *       "bonuses": [],
 *       "currency": "USD",
 *       "currentOverages": 0,
 *       "currentOveragesWithPrecision": 0,
 *       "currentUsage": 5469,
 *       "currentUsageWithPrecision": 5469.38,
 *       "displayName": "Credit",
 *       "displayNamePlural": "Credits",
 *       "freeTrialInfo": null,
 *       "nextDateReset": 1777593600,
 *       "overageCap": 10000,
 *       "overageCapWithPrecision": 10000,
 *       "overageCharges": 0,
 *       "overageRate": 0.04,               // 每次超额请求单价，单位见 currency
 *       "resourceType": "CREDIT",          // 观测到的唯一取值
 *       "unit": "INVOCATIONS",
 *       "usageLimit": 10000,
 *       "usageLimitWithPrecision": 10000
 *     }
 *   ],
 *   "userInfo": {
 *     "email": "user@example.com",         // 请求带 isEmailRequired=true 时返回真实邮箱；
 *                                          // 不带此参数时恒为 null（上游的 PII 默认）
 *     "userId": "d-<directoryId>.<userSubId>"  // IAM Identity Center directory user ID
 *   }
 * }
 * ```
 *
 * ## 共享额度池(credit sharing)的席位(实测抓取)
 *
 * 与上面的差别只在这几处:
 *
 * ```json
 * {
 *   "subscriptionInfo": {
 *     "subscriptionTitle": "KIRO CREDIT POOLING",
 *     "type": "KIRO_POOLING_SEAT",
 *     "upgradeCapability": "UPGRADE_INCAPABLE"
 *   },
 *   "usageBreakdownList": [
 *     { "dimensionType": "NON_POOLED", "currentUsage": 0 },              // 没有 usageLimit
 *     { "dimensionType": "POOLED", "currentUsage": 0, "usageLimit": 109 } // 整个池的总额,不是本人的
 *   ]
 * }
 * ```
 *
 * 两项都没有 `overageRate` / `overageCap`。按人订阅的响应带不带 `dimensionType` 没有核实过,所以
 * 选「本人那一项」时只排除 `POOLED`,不要求 `NON_POOLED`(见 `summarizeUsageLimits`)。
 *
 * `getUsageLimits()` 固定带 `isEmailRequired=true`,所以 `/kiro/usage` 会下发邮箱(账户绑定了邮箱时)。
 */
export interface UsageLimitsResponse {
  nextDateReset?: number;
  overageConfiguration?: OverageConfiguration;
  subscriptionInfo?: SubscriptionInfo;
  usageBreakdownList: UsageBreakdown[];
  userInfo?: UserInfo;
}

export interface OverageConfiguration {
  /** 观测到 "DISABLED" / "ENABLED" */
  overageStatus?: string;
}

/**
 * `email` 只在请求带 `isEmailRequired=true` 时填充,否则为 null。`userId` 对 SSO 用户形如
 * `d-<directoryId>.<userSubId>`。
 */
export interface UserInfo {
  email: string | null;
  userId?: string;
}

export interface SubscriptionInfo {
  subscriptionTitle?: string;
  type?: string;
}

export interface UsageBreakdown {
  /** 共享额度池的账号才有:"POOLED"(池的总额)/ "NON_POOLED" */
  dimensionType?: string;
  currentUsage: number;
  currentUsageWithPrecision: number;
  bonuses: Bonus[];
  freeTrialInfo?: FreeTrialInfo;
  nextDateReset?: number;
  /** USD / 超额 credit;共享额度池的席位不带 */
  overageRate?: number;
  usageLimit: number;
  usageLimitWithPrecision: number;
}

export interface Bonus {
  currentUsage: number;
  usageLimit: number;
  status?: string;
}

export interface FreeTrialInfo {
  currentUsage: number;
  currentUsageWithPrecision: number;
  freeTrialExpiry?: number;
  freeTrialStatus?: string;
  usageLimit: number;
  usageLimitWithPrecision: number;
}
