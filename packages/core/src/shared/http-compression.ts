/**
 * 下游 HTTP 透明压缩:请求体按 `Content-Encoding` 解压,`reply.send` 发出的响应按
 * `Accept-Encoding` 协商压缩。只在客户端主动协商时生效,handler / 转换 / 计费逻辑一概不知情。
 *
 * ## 兼容性(红线)
 *
 * - 不带 `Content-Encoding`(或为 `identity`)的请求:原样交给 Fastify,与没有这一层时完全相同。
 * - 不带 `Accept-Encoding`(或只接受 `identity`)的客户端:响应字节不变。
 * - **唯一的例外**:带了 `Content-Encoding`(`identity` 除外)而 body 实际是明文的请求,以前头被
 *   忽略、照常解析,现在按声明解码 —— 认识的 coding 解不开 → 400,不认识的 → 415。
 *
 * ## 覆盖面
 *
 * - **只装在 Claude / OpenAI 路由自己的作用域里**(`routes/claude.ts`、`routes/openai.ts`)。装到根上会
 *   波及插件路由:插件拿到解压后的 body 却仍看到压缩时的头,流式响应被攒住,插件自己注册
 *   `@fastify/compress` 时 decorator 冲突、进程起不来。
 * - **SSE 不压缩**。流式 handler 直写 `reply.raw`,不经过 `onSend`;在外面套 zlib 会让
 *   `safeWrite` / `awaitDrain` 读到 zlib 流而非 socket 的状态,断连检测、背压与 drain 计费全部失真。
 * - 只管网关与下游客户端之间;上游(Kiro)的 wire 以 kiro-cli profile 为准,见 `kiro/client-profile.ts`。
 *
 * ## 请求解压的四条规则
 *
 * 1. **先鉴权再解压**。路由的鉴权在 `preHandler`,晚于 body 解析;几百字节能解出 50 MB JSON,
 *    不先验 key 就等于让任何人低成本卡住事件循环。明文请求的鉴权时机不变。
 * 2. **只接受一层 coding**,多层 → 415。多层时中间层的输出没有上限,头里还能塞几千个 coding。
 * 3. **解压量以路由 bodyLimit 封顶**(`maxOutputLength`),越限即停。`@fastify/compress@9.4.2` 自带的
 *    解压在 413 之后仍会把剩余输入解到底,所以关掉它的 `globalDecompression`。
 * 4. **Fastify 开始读才动手,上传收完才解码**。提前接管 body,Fastify 不读它就回 415 时连接会卡死;
 *    上传中途报错,Fastify 会关连接,客户端只看到 broken pipe 而不是 400 / 413。
 */

import { finished, Readable } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import fastifyCompress from '@fastify/compress';
import {
  errorCodes,
  type FastifyInstance,
  type FastifyRequest,
  type preParsingHookHandler,
} from 'fastify';
import { authenticate } from './auth-hook.js';

type Decode = (encoded: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>;

/** 网关能解的请求 content-coding。多帧 zstd 需要 Node ≥ 24.22(更早的版本只解第一帧)。 */
const DECODERS: ReadonlyMap<string, Decode> = new Map<string, Decode>([
  ['zstd', promisify(zlib.zstdDecompress)],
  ['br', promisify(zlib.brotliDecompress)],
  ['gzip', promisify(zlib.gunzip)],
  ['deflate', promisify(zlib.inflate)],
]);

/** 415 时回给客户端的 `Accept-Encoding`(RFC 7694 §3),客户端据此降级重发。 */
const ACCEPTED_REQUEST_ENCODINGS = [...DECODERS.keys()].join(', ');

/** Fastify 不解析 body 的方法(`fastify.js` 的 bodyless 表);`preParsing` 对它们也会跑。 */
const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'TRACE']);

/** 请求体的 content-coding 有问题;Fastify 按 `statusCode` / `code` 回响应。 */
class ContentEncodingError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ContentEncodingError';
  }
}

/** 给一组路由装上双向压缩。在该作用域注册路由之前调用(插件靠 `onRoute` 挂到每条路由上)。 */
export async function registerHttpCompression(
  scope: FastifyInstance,
  apiKey: string,
): Promise<void> {
  await scope.register(fastifyCompress, {
    // 只用插件的响应压缩;请求解压见下(原因见文件头规则 3)。
    globalDecompression: false,
    // 缓冲好的 payload 一律同步压成一个带 Content-Length 的 Buffer,与不压缩时同形。超过
    // syncThreshold 时插件改走流式压缩,而流式 send 推迟写响应头;handler 是 async + reply.send
    // 不 return reply,Fastify 在 resolve 时见头未写出会补一次 send(undefined) → 响应体为空。
    syncThreshold: Number.POSITIVE_INFINITY,
    // 同步压缩占事件循环:gzip / deflate 用 level 1(CPU 约为默认 6 的 1/8,JSON 压缩率差得不多);
    // br 沿用插件默认 quality 4,zstd 沿用默认级别,本来就便宜。
    zlibOptions: { level: 1 },
  });
  scope.addHook('preParsing', createDecodeHook(apiKey));
}

function createDecodeHook(apiKey: string): preParsingHookHandler {
  return (request, reply, payload, done) => {
    const codings = contentCodings(request);
    if (codings.length === 0) {
      done(null, payload);
      return;
    }

    // 401 已发出;不调 done,请求到此为止。
    if (!authenticate(request, reply, apiKey)) return;

    const decode = codings.length === 1 ? DECODERS.get(codings[0]) : undefined;
    if (decode === undefined) {
      reply.header('accept-encoding', ACCEPTED_REQUEST_ENCODINGS);
      done(
        new ContentEncodingError(
          415,
          'UNSUPPORTED_CONTENT_ENCODING',
          `Unsupported request Content-Encoding; use one of: ${ACCEPTED_REQUEST_ENCODINGS}`,
        ),
      );
      return;
    }

    const limit = request.routeOptions.bodyLimit;
    done(null, new DecodedBody(payload, decode, limit, () => reply.raw.destroyed));
  };
}

/** 请求体上需要解开的 coding;没有 body 的请求不碰,判据同 `fastify/lib/handle-request.js`。 */
function contentCodings(request: FastifyRequest): string[] {
  const { 'content-encoding': header, 'content-length': length } = request.headers;
  if (header === undefined || BODYLESS_METHODS.has(request.method)) return [];
  const hasBody =
    request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
  if (!hasBody) return [];
  return header
    .toLowerCase()
    .split(',')
    .map((coding) => coding.trim())
    .filter((coding) => coding !== '' && coding !== 'identity')
    .map((coding) => (coding === 'x-gzip' ? 'gzip' : coding));
}

/** 交给 Fastify 读的解码后 body。第一次被读时才去收上传、解码(文件头规则 4)。 */
class DecodedBody extends Readable {
  /** Fastify 约定的属性:`content-length` 按这个值(压缩后的长度)核对。 */
  receivedEncodedLength = 0;

  constructor(
    private readonly source: Readable,
    private readonly decode: Decode,
    private readonly limit: number,
    private readonly isClientGone: () => boolean,
  ) {
    super();
    // 插件的 preParsing hook 可能接手这个流却不监听 error,别让一个坏请求体把进程带走。
    this.on('error', () => {});
  }

  override _read(): void {
    this.load().then(
      (body) => {
        this.push(body);
        this.push(null);
      },
      (err: Error) => this.destroy(err),
    );
  }

  private async load(): Promise<Buffer> {
    const encoded = await collect(this.source, this.limit);
    this.receivedEncodedLength = encoded.length;
    const body = await this.decode(encoded, { maxOutputLength: this.limit }).catch((err) => {
      if (err.code === 'ERR_BUFFER_TOO_LARGE') throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
      // zlib 的内部文案不进响应
      throw new ContentEncodingError(
        400,
        'INVALID_ENCODED_BODY',
        'Request body could not be decoded with its declared Content-Encoding',
      );
    });
    // 解码期间断连的 'close' 早于 handler 订阅,它收不到;不在这里拦住就会替已走的客户端打上游。
    if (this.isClientGone()) {
      throw new ContentEncodingError(400, 'CLIENT_CLOSED_REQUEST', 'Client closed the request');
    }
    return body;
  }
}

/** 收完整个上传。越过 limit 立即报错,之后的字节照收不存 —— 与 Fastify 处理明文超限一致。 */
function collect(source: Readable, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    source.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length <= limit) {
        chunks.push(chunk);
        return;
      }
      chunks.length = 0;
      reject(new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE());
    });
    finished(source, (err) => (err ? reject(err) : resolve(Buffer.concat(chunks))));
  });
}
