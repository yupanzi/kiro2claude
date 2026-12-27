/**
 * OpenAI Responses API 请求 → Claude MessagesRequest。
 *
 * 与 chat 端点一样,产出 Claude 内部请求后交 `convertRequest` 复用全链路。
 * Responses 特有:`input` 是 items 数组(message / function_call /
 * function_call_output / reasoning)、`instructions` 是 system、`tools` 扁平
 * (name 在顶层)、`reasoning.effort` 控 effort。
 *
 * ★ code mode(踩坑「Codex code mode」):Codex 对已知模型名把工具挪进 `input` 的
 * `additional_tools` item,顶层 `tools` 与 `instructions` 消失。工具来源取两处并集,
 * 判别只看字段在不在、**不看模型名**。namespace 容器的展开见 `expandNamespaces`
 * (漏展开 = 零工具上送)。`type:"custom"` 的 freeform 工具包成单 `input` 字段的 JSON
 * 工具转发(见 FREEFORM_TOOL_SCHEMA),名字须随返回值传到响应侧,否则被错编成 `function_call`。
 */

import { mapModel } from '../../claude/converter.js';
import { decodeReasoningEnvelope } from '../../claude/reasoning-envelope.js';
import type {
  Message as ClaudeMessage,
  ContentBlock,
  MessagesRequest,
  Tool,
} from '../../claude/types.js';
import { getLogger } from '../../shared/logger.js';
import {
  buildClaudeTool,
  coalesceToolResultMessages,
  parseDataUri,
  REMOTE_IMAGE_PLACEHOLDER,
  reasoningConfigFromEffort,
} from '../converter.js';
import {
  FREEFORM_ADAPTATION_NOTE,
  FREEFORM_TOOL_SCHEMA,
  wrapFreeformInput,
} from '../freeform-tool.js';
import type {
  ResponsesAgentMessageItem,
  ResponsesContentPart,
  ResponsesInputItem,
  ResponsesRequest,
  ResponsesTool,
} from './types.js';

/**
 * 判别携带工具的 input item:看结构(有 `tools` 数组)而非 type 名,换 item 名仍接得住;
 * 畸形条目由 `convertTools` 校验兜住。收集与跳过两处共用,漏改一处 = 工具集被静默当成
 * 空 user 消息塞进历史。
 */
function isToolsCarrier(item: ResponsesInputItem): item is ResponsesInputItem & {
  tools: ResponsesTool[];
} {
  const it = item as { tools?: unknown; content?: unknown };
  // 带 content 的不算:不能吞掉有内容的消息(丢了无痕迹);工具载体不带 content。
  return Array.isArray(it.tools) && it.content === undefined;
}

/** content parts → 纯文本(system/instructions)。 */
function partsText(content: string | ResponsesContentPart[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const p of content) {
    if (p && typeof p === 'object') {
      if ((p.type === 'input_text' || p.type === 'output_text') && typeof p.text === 'string') {
        parts.push(p.text);
      } else if (p.type === 'refusal' && typeof p.refusal === 'string') {
        parts.push(p.refusal);
      }
    }
  }
  return parts.join('\n');
}

/**
 * Codex multi-agent:子 agent 完成后,Codex 在父线程紧跟 `wait` 的工具输出插一条只含
 * `<subagent_notification>…</subagent_notification>` 的 user 消息。它是客户端通知,不是新的用户输入:
 * kiro-cli 里子 agent 的结果是 `invoke_sub_agent` 的 tool result,父会话 acid 不变。所以把它并进前一条
 * 工具结果消息(两者在 Kiro 层本就合并上送,模型所见不变)。只认「整条都是通知 + 前一条是工具结果」;
 * 这条约定只在 Responses 适配层生效,不进 Messages / Chat 共用的轮次规则。
 */
const SUBAGENT_NOTIFICATION = /^<subagent_notification>[\s\S]*<\/subagent_notification>$/;

function blocksOf(content: unknown): ContentBlock[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : (content as ContentBlock[]);
}

function isSubagentNotification(msg: ClaudeMessage): boolean {
  if (msg.role !== 'user') return false;
  const blocks = blocksOf(msg.content);
  return (
    blocks.length > 0 &&
    blocks.every(
      (b) =>
        b.type === 'text' &&
        typeof b.text === 'string' &&
        SUBAGENT_NOTIFICATION.test(b.text.trim()),
    )
  );
}

function carriesToolResult(msg: ClaudeMessage): boolean {
  return (
    msg.role === 'user' &&
    Array.isArray(msg.content) &&
    (msg.content as ContentBlock[]).some((b) => b?.type === 'tool_result')
  );
}

/** content parts → Claude ContentBlock[](text/image)。 */
function partsToBlocks(content: string | ResponsesContentPart[]): string | ContentBlock[] {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks: ContentBlock[] = [];
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if ((p.type === 'input_text' || p.type === 'output_text') && typeof p.text === 'string') {
      blocks.push({ type: 'text', text: p.text });
    } else if (p.type === 'refusal' && typeof p.refusal === 'string') {
      blocks.push({ type: 'text', text: p.refusal });
    } else if (p.type === 'input_image') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const parsed = url ? parseDataUri(url) : undefined;
      if (parsed) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: parsed.media_type, data: parsed.data },
        });
      } else {
        blocks.push({ type: 'text', text: REMOTE_IMAGE_PLACEHOLDER });
        getLogger().warn({
          msg: 'responses: remote input_image unsupported, placeholder inserted',
        });
      }
    }
  }
  return blocks;
}

/**
 * 工具 output 先转 Claude blocks:Codex 的 view_image/image() 把 input_image 放在工具结果里,
 * 不能经 partsText 丢掉。图片留在 tool_result 内,由 `extractToolResultContent` 提升到 Kiro
 * images 并保留关联。纯文本仍压成字符串;远程图片用占位提示。
 */
function toolOutputContent(output: string | ResponsesContentPart[]): string | ContentBlock[] {
  const content = partsToBlocks(output);
  if (typeof content === 'string' || content.some((block) => block.type === 'image')) {
    return content;
  }
  return content.map((block) => block.text ?? '').join('\n');
}

/**
 * 单个 input item → Claude Message。开头的 system/developer 收进 system[] 并返回 undefined;
 * 对话开始后的原位保留为 role:"system" 消息。未识别的 type 记进 `unknownTypes`,由调用方每请求
 * 汇总成一行(客户端每轮重放全部历史,逐条打日志随会话长度平方级增长)。
 */
function convertInputItem(
  item: ResponsesInputItem,
  systemParts: string[],
  unknownTypes: Set<string>,
  leading: boolean,
  replay: ReasoningReplay,
): ClaudeMessage | undefined {
  // 工具载体(code mode)已由 collectTools 取走;它带 role:'developer',落进 message 分支
  // 会把工具集当 system 文本灌进去。
  if (isToolsCarrier(item)) return undefined;

  // message item(type 缺省即 message)
  if (!('type' in item) || item.type === undefined || item.type === 'message') {
    const m = item as Extract<ResponsesInputItem, { role: string }>;
    if (m.role === 'system' || m.role === 'developer') {
      const t = partsText(m.content);
      if (!t) return undefined;
      // A mid-thread one is folded into the adjacent user turn downstream, same as Chat.
      if (leading) {
        systemParts.push(t);
        return undefined;
      }
      return { role: 'system', content: t };
    }
    return {
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: partsToBlocks(m.content),
    };
  }

  if (item.type === 'function_call') {
    let input: unknown = {};
    if (typeof item.arguments === 'string' && item.arguments.trim()) {
      try {
        input = JSON.parse(item.arguments);
      } catch {
        input = {};
      }
    }
    return {
      role: 'assistant',
      content: [{ type: 'tool_use', id: item.call_id, name: item.name, input }],
    };
  }

  // freeform 调用历史:裸文本 `input` 按替身 schema 包回,与本轮工具定义同形。非字符串落 '':
  // 替身 schema `required:['input']`,undefined 会被 JSON.stringify 丢键 → 上游收到 `{}`。
  if (item.type === 'custom_tool_call') {
    return {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: item.call_id,
          name: item.name,
          input: wrapFreeformInput(typeof item.input === 'string' ? item.input : ''),
        },
      ],
    };
  }

  // 工具结果(function / freeform 同一分支):`output` 形态见 types.ts `ResponsesToolOutputItem`。
  // parts 须转 Claude blocks:不能直塞原数组,也不能只抽文本(看图工具会失效)。
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
    return {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: item.call_id, content: toolOutputContent(item.output) },
      ],
    };
  }

  // 网关签发的信封(claude/reasoning-envelope.ts)只校验与计数,原样作为 `redacted_thinking.data`
  // 交给 Kiro converter(还原成 `reasoningContent` 只在那一处)。否则退回 summary:无签名 thinking 块
  // 不上 wire(Kiro converter 只回传带签名的推理)。认不出的 encrypted_content(含 null)不当推理上送。
  if (item.type === 'reasoning') {
    if (typeof item.encrypted_content === 'string') {
      const decoded = decodeReasoningEnvelope(item.encrypted_content, replay.modelId);
      if (decoded.ok) {
        replay.replayed += 1;
        return {
          role: 'assistant',
          content: [{ type: 'redacted_thinking', data: item.encrypted_content }],
        };
      }
      replay.dropped[decoded.reason] += 1;
    }
    const summary: string[] = [];
    if (Array.isArray(item.summary)) {
      for (const part of item.summary) {
        if (
          part &&
          typeof part === 'object' &&
          'type' in part &&
          part.type === 'summary_text' &&
          'text' in part &&
          typeof part.text === 'string' &&
          part.text.length > 0
        ) {
          summary.push(part.text);
        }
      }
    }
    if (summary.length === 0) return undefined;
    return {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: summary.join('\n\n') }],
    };
  }

  if (item.type === 'agent_message') {
    const converted = convertAgentMessage(item);
    if (converted) return converted;
    // 认不出的 agent_message 仍按未知登记,别静默吞掉一条线程间消息。
    unknownTypes.add('agent_message');
    return undefined;
  }

  // 其余未知 type 登记:不记的话客户端换形态(如 code mode)会零痕迹静默降级。
  unknownTypes.add(String(item.type));
  return undefined;
}

/**
 * multi-agent v2 线程间信封的结构化头;三类信封见 `convertAgentMessage`。
 */
const AGENT_ENVELOPE_MARKER = 'Message Type:';
/** 从明文头里取 `Message Type: <KIND>` 的值;只认整个 token,`MESSAGE_V2` 不等于 `MESSAGE`。 */
const MESSAGE_TYPE_PATTERN = new RegExp(`${AGENT_ENVELOPE_MARKER}[ \\t]*([A-Za-z0-9_]+)`);
/**
 * 正文走 `encrypted_content` 且允许转成明文的信封类型(白名单)。`NEW_TASK` 的任务正文、
 * `MESSAGE` 的消息正文都是给接收线程模型看的,不转 = 接收方收到空 `Payload:`。`FINAL_ANSWER`
 * 正文在 `input_text`,不在名单里;它若改成分离正文,先抓脱敏 fixture 确认再加。
 */
const PLAINTEXT_BODY_MESSAGE_TYPES: ReadonlySet<string> = new Set(['NEW_TASK', 'MESSAGE']);

/**
 * multi-agent v2 的 `agent_message` 信封 → 一条普通 user message。
 *
 * Kiro 只有 user/assistant 通道,不转换就整条落进 `unknownTypes`。三类信封都必须转,丢了的后果:
 *   - `NEW_TASK`(父 → 子,正文在 `encrypted_content`):子线程收到空 Payload,拿着没有任务的
 *     prompt 开工。
 *   - `MESSAGE`(子 → 父,`send_message` 发出,正文在 `encrypted_content`):父线程只看到空
 *     `Payload:`,把空回执误读成简短确认(「过早的 OK」)。
 *   - `FINAL_ANSWER`(子 → 父,正文在 `input_text` 的 `Payload:` 段):父线程永远看不到子 agent
 *     的答案。★ 很隐蔽:`wait_agent` 的结果只有 `{"message":"Wait completed.","timed_out":false}`,
 *     不含答案,链路全绿、父线程却在空手总结。
 *
 * ★ 判据分两层,**别合并**:
 *   1. 转不转这条信封:看有没有 `Message Type:` 头。够窄,又不必逐类型白名单(新增类型被丢 =
 *      模型失明,更糟)。
 *   2. `encrypted_content` 转不转明文:只在 `PLAINTEXT_BODY_MESSAGE_TYPES` 白名单信封里。名单外
 *      同名字段的语义网关不掌握,转出去是泄漏(`reasoning.encrypted_content` 是不可解码的密文、
 *      另一个 item type,不进本函数)。类型按整个 token 比对,不做前缀匹配。
 *
 * 元信息头与正文都保留且保持原顺序:Sender / Task name / Payload 分段告诉接收方谁发的、派活还是
 * 交活。`author` / `recipient` 是客户端路由信息,不进模型上下文。正文不进日志,只记类型与是否转了正文。
 */
function convertAgentMessage(item: ResponsesAgentMessageItem): ClaudeMessage | undefined {
  const parts: ResponsesContentPart[] = Array.isArray(item.content) ? item.content : [];
  const headerText = parts
    .filter((p) => p?.type === 'input_text' && typeof p.text === 'string')
    .map((p) => (p as { text: string }).text)
    .join('\n');
  if (!headerText.includes(AGENT_ENVELOPE_MARKER)) return undefined;
  const messageType = MESSAGE_TYPE_PATTERN.exec(headerText)?.[1];
  const allowPlaintextBody =
    messageType !== undefined && PLAINTEXT_BODY_MESSAGE_TYPES.has(messageType);

  const blocks: ContentBlock[] = [];
  let bodyConverted = false;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'encrypted_content') {
      // 白名单外信封的 encrypted_content 跳过(见上「判据分两层」),不记内容。
      if (!allowPlaintextBody) continue;
      if (typeof part.encrypted_content === 'string' && part.encrypted_content) {
        blocks.push({ type: 'text', text: part.encrypted_content });
        bodyConverted = true;
      }
      continue;
    }
    const converted = partsToBlocks([part]);
    if (typeof converted !== 'string') blocks.push(...converted);
  }
  if (blocks.length === 0) return undefined;
  getLogger().info({
    msg: 'responses: converted multi-agent envelope',
    // 只记路由信息与类别,不记 Payload(日志红线)。
    message_type: messageType ?? 'unknown',
    body_converted: bodyConverted,
    author: item.author,
    recipient: item.recipient,
  });
  return { role: 'user', content: blocks };
}

/**
 * Kiro 的 `inputSchema.json` 只吃标准 JSON Schema。`encrypted` 是 Codex 给 multi-agent 参数加的
 * 私有关键字(如 `spawn_agent.message`),留着可能被上游拒收或让模型吐空参数。
 *
 * ★ 只在被展开的 namespace 工具 schema 内递归剥这一个键,别升级成全局清洗未知关键字:普通工具
 * 的 schema 是客户端与模型的约定,网关改写等于换掉工具语义。只认键名、不看值。
 */
function stripEncryptedKeyword(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripEncryptedKeyword);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'encrypted') continue;
    out[key] = stripEncryptedKeyword(value);
  }
  return out;
}

/**
 * 摊平后的工具 + 来源 namespace(`undefined` = 顶层或默认 `functions`)。
 *
 * ★ 来源标在工具上,映射表由 `collectTools` 去重后再建。展开时直接写映射的话,去重丢掉后来的
 * 同名工具而映射不回滚 →「保留 A 的工具、按 B 的 namespace 路由」,客户端执行另一个 handler。
 */
interface NamespacedTool {
  tool: ResponsesTool;
  namespace?: string;
}

/**
 * 就地展开一层 namespace 容器(踩坑「Codex code mode」)。要点:`functions` 与其余 namespace
 * 展开方式相同、回程方式不同。
 *
 * - `functions` 是 OpenAI 工具协议的默认命名空间,子工具按裸名回调(Codex 侧
 *   `with_default_namespace()` 把无 namespace 与 `"functions"` 归一,`functions.exec` 拼名反而
 *   不认)→ 不记映射,响应侧照旧发裸名。
 * - 其余 namespace(subagent 的 `collaboration`)必须记映射,响应侧把 `namespace` 写回
 *   `function_call`,否则客户端 router 按裸名查不到 handler,回 `unsupported call`
 *   (对照实验见 `tools/codex/README.md` subagent 节)。
 *
 * wire 上没有字段表达「默认命名空间」,只能按名字认 `functions`。
 *
 * ★ 同名冲突交给 `collectTools` 的先出现者优先去重,这里不裁决:裸名反推不出该发哪个
 * `namespace`,发错 = 客户端执行另一个动作。真实 wire 无冲突(functions 三个 / collaboration 六个)。
 *
 * ★ 一层、不递归:真实 wire 恰好一层,递归会给自嵌套的畸形请求开一条栈溢出 → 500 的通道;
 * 更深的容器原样落到 convertTools 按未支持 type 丢弃。
 */
function expandNamespaces(list: ResponsesTool[]): NamespacedTool[] {
  const out: NamespacedTool[] = [];
  for (const t of list) {
    if (t?.type !== 'namespace' || !Array.isArray(t.tools)) {
      if (t) out.push({ tool: t });
      continue;
    }
    // 默认命名空间的子工具按裸名回调,不带 namespace 回程。
    const namespace = t.name === 'functions' ? undefined : t.name;
    for (const sub of t.tools) {
      if (!sub || typeof sub !== 'object') continue;
      if (namespace === undefined) {
        out.push({ tool: sub });
        continue;
      }
      out.push({
        tool: sub.parameters
          ? { ...sub, parameters: stripEncryptedKeyword(sub.parameters) as Record<string, unknown> }
          : sub,
        namespace: String(namespace),
      });
    }
  }
  return out;
}

/**
 * 汇总工具来源:顶层 `tools` + `input` 里所有 `additional_tools` item(code mode)。两者互斥出现,
 * 按并集处理才不依赖模型名;都先过 `expandNamespaces`,同名先出现者为准(顶层先扫,故顶层优先)。
 *
 * `namespaces` 在去重之后才落表,表里每个名字对应真正上送的工具(见 `NamespacedTool`)。映射每请求
 * 新建,不能提到模块级:并发请求共享一份表会让 A 的调用按 B 的 namespace 路由。
 */
function collectTools(req: ResponsesRequest): {
  tools: ResponsesTool[];
  namespaces: Map<string, string>;
} {
  const merged: ResponsesTool[] = [];
  const namespaces = new Map<string, string>();
  const seen = new Set<string>();
  const take = (list: ResponsesTool[] | undefined): void => {
    if (!Array.isArray(list)) return;
    for (const { tool, namespace } of expandNamespaces(list)) {
      if (!tool || typeof tool !== 'object') continue;
      // 只按 name 去重:无名工具会被 convertTools 丢弃。
      if (tool.name) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        if (namespace) namespaces.set(tool.name, namespace);
      }
      merged.push(tool);
    }
  };
  take(req.tools);
  for (const item of Array.isArray(req.input) ? req.input : []) {
    if (item && typeof item === 'object' && isToolsCarrier(item)) take(item.tools);
  }
  return { tools: merged, namespaces };
}

/**
 * Responses 扁平 tools → Claude tools + freeform 工具名集合(供响应侧还原 `custom_tool_call`)。
 * `function` 直转;`custom` 用替身 schema 包成 JSON 工具;`namespace` 已被 `expandNamespaces`
 * 摊平,落到这里的只剩畸形的第二层容器,按未支持 type 丢弃。
 */
function convertTools(tools: ResponsesTool[]): { tools?: Tool[]; customToolNames: Set<string> } {
  const out: Tool[] = [];
  const customToolNames = new Set<string>();
  for (const t of tools) {
    if (typeof t.name !== 'string' || !t.name) {
      getLogger().warn({ msg: 'responses: unnamed tool ignored', tool_type: t.type });
      continue;
    }
    if (t.type === 'function') {
      out.push(buildClaudeTool(t.name, t.description, t.parameters));
      continue;
    }
    if (t.type === 'custom') {
      const description =
        (typeof t.description === 'string' ? t.description : '') + FREEFORM_ADAPTATION_NOTE;
      out.push(buildClaudeTool(t.name, description, FREEFORM_TOOL_SCHEMA));
      customToolNames.add(t.name);
      continue;
    }
    getLogger().warn({ msg: 'responses: unsupported tool type ignored', tool_type: t.type });
  }
  return { tools: out.length > 0 ? out : undefined, customToolNames };
}

/**
 * 请求侧算出、**必须**随 payload 交给响应侧的工具元数据;漏传不报错,只会让客户端拒绝执行工具:
 *
 * - `customToolNames`:产 `custom_tool_call` 还是 `function_call`。漏传 → freeform 调用被错编,
 *   客户端拿不到工具文本。
 * - `toolNamespaces`:`function_call` 上写不写 `namespace`。漏传 → router 回 `unsupported call`
 *   (subagent 六个工具全废)。
 *
 * ★ 打包成一个对象传,别拆成平行参数:handler → transport → encoder 链路长,拆开多一条
 * 「传了 A 忘了 B」的静默分叉。
 */
export interface ResponsesToolCodec {
  customToolNames: ReadonlySet<string>;
  /** 工具名 → namespace。**每请求**新建,绝不共享(见 `collectTools`)。 */
  toolNamespaces: ReadonlyMap<string, string>;
}

/** 本请求 reasoning item 的回传统计;进 handler 那一行请求日志。 */
export interface ReasoningReplay {
  /** 当前请求映射后的上游 modelId;信封只在同模型下回传。 */
  modelId: string | undefined;
  replayed: number;
  dropped: { foreign: number; malformed: number; model_mismatch: number };
}

export interface ResponsesConversion {
  payload: MessagesRequest;
  codec: ResponsesToolCodec;
  reasoningReplay: ReasoningReplay;
}

export function convertResponsesRequest(req: ResponsesRequest): ResponsesConversion {
  const systemParts: string[] = [];
  if (typeof req.instructions === 'string' && req.instructions) systemParts.push(req.instructions);

  const messages: ClaudeMessage[] = [];
  const unknownTypes = new Set<string>();
  const reasoningReplay: ReasoningReplay = {
    modelId: mapModel(req.model),
    replayed: 0,
    dropped: { foreign: 0, malformed: 0, model_mismatch: 0 },
  };
  const input = req.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const msg = convertInputItem(
        item,
        systemParts,
        unknownTypes,
        messages.length === 0,
        reasoningReplay,
      );
      if (!msg) continue;
      const prev = messages.at(-1);
      if (prev && isSubagentNotification(msg) && carriesToolResult(prev)) {
        prev.content = [...(prev.content as ContentBlock[]), ...blocksOf(msg.content)];
      } else {
        messages.push(msg);
      }
    }
  }
  // 每请求一行、按 type 去重(理由见 convertInputItem)。
  if (unknownTypes.size > 0) {
    getLogger().warn({
      msg: 'responses: unknown input item types ignored',
      item_types: [...unknownTypes],
    });
  }

  const system = systemParts.length > 0 ? systemParts.map((text) => ({ text })) : undefined;
  // tool_choice=none 复用同一条路径:空列表 → 无工具、空名字集合、空 namespace 表。
  const collected =
    req.tool_choice === 'none'
      ? { tools: [] as ResponsesTool[], namespaces: new Map<string, string>() }
      : collectTools(req);
  const { tools, customToolNames } = convertTools(collected.tools);

  const { thinking, output_config } = reasoningConfigFromEffort(req.reasoning?.effort);

  const max_tokens = req.max_output_tokens ?? 32000;

  return {
    payload: {
      model: req.model,
      max_tokens,
      messages: coalesceToolResultMessages(messages),
      stream: req.stream,
      system,
      tools,
      tool_choice: req.tool_choice,
      thinking,
      output_config,
    },
    // namespace 表按实际上送的工具收窄:convertTools 丢掉的工具不会被调用,留着只会让同名
    // 历史 item 被误加 namespace。
    codec: {
      customToolNames,
      toolNamespaces: new Map(
        [...collected.namespaces].filter(([name]) => tools?.some((t) => t.name === name)),
      ),
    },
    reasoningReplay,
  };
}
