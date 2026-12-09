// agent-wechat /v1 的 HTTP 客户端。纯 ESM、零第三方依赖、Node >= 20。
// 语义对照 astrbot_plugin_wechat_native/native_client.py：同样的路径、同样的幂等与游标规则。
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const JSON_LIMIT_BYTES = 1024 * 1024; // 与 Python 侧 _MAX_JSON_BYTES 对齐
const FRAME_LIMIT_BYTES = 1024 * 1024;
const MAX_CURSOR = 9223372036854775807n;
const TEXT_LIMIT_BYTES = 65536;
const QUOTE_TEXT_LIMIT_BYTES = 16384;
const FORWARDED_ITEM_ID = /^[0-9]{1,3}(?:_[0-9]{1,3}){0,4}$/;

const PENDING_MEDIA_STATES = new Set(['queued', 'running', 'pending']);
const READY_MEDIA_STATES = new Set(['available', 'completed', 'succeeded']);
const FAILED_MEDIA_STATES = new Set(['failed', 'partial', 'cancelled', 'interrupted', 'expired', 'recalled', 'needs_review']);

/** /v1 返回的错误。只带状态码、错误码和路径，绝不含 token 或服务端响应体。 */
export class NativeError extends Error {
  constructor(status, code = 'request_failed', path = '') {
    super(`${status} ${code}${path ? ` (${path})` : ''}`);
    this.name = 'NativeError';
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 字段类型表：string=非空字符串，text=允许空串，其余按字面量。
function assertFields(value, path, fields) {
  if (!isPlainObject(value)) throw new NativeError(502, 'invalid_response', path);
  for (const [name, type] of Object.entries(fields)) {
    const actual = value[name];
    let ok;
    switch (type) {
      case 'string':
        ok = typeof actual === 'string' && actual.length > 0;
        break;
      case 'text':
        ok = typeof actual === 'string';
        break;
      case 'number':
        ok = typeof actual === 'number' && Number.isFinite(actual);
        break;
      case 'boolean':
        ok = typeof actual === 'boolean';
        break;
      case 'array':
        ok = Array.isArray(actual);
        break;
      case 'object':
        ok = isPlainObject(actual);
        break;
      default:
        ok = false;
    }
    if (!ok) throw new NativeError(502, 'invalid_response', `${path}.${name}`);
  }
  return value;
}

function assertString(value, path) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new NativeError(400, 'invalid_argument', path);
  }
  return value;
}

function segment(value, path) {
  return encodeURIComponent(assertString(value, path));
}

// 游标是非负十进制字符串；用 BigInt 比较，避免超出 Number 精度后误判。
function assertCursor(value, path, status, code) {
  if (typeof value !== 'string' || !/^[0-9]{1,19}$/.test(value) || BigInt(value) > MAX_CURSOR) {
    throw new NativeError(status, code, path);
  }
  return value;
}

function isRetryableStatus(status) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

function networkError(error, path) {
  const name = error && typeof error === 'object' ? error.name : '';
  return new NativeError(0, name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'network_error', path);
}

function errorCode(text, status) {
  const fallback = status === 410 ? 'event_cursor_expired' : status === 413 ? 'image_size_limit' : 'request_failed';
  try {
    const value = JSON.parse(text);
    const code = value && value.error && value.error.code;
    if (typeof code === 'string' && code.length > 0) return code;
  } catch {
    // 错误体不可解析时保留 HTTP 状态推导出的默认 code
  }
  return fallback;
}

// Idempotency-Key 只允许可见 ASCII（33..126），否则服务端会拒绝。
function normalizeKey(key, path) {
  if (key === undefined || key === null) return randomUUID();
  if (typeof key !== 'string' || key.length === 0) throw new NativeError(400, 'invalid_idempotency_key', path);
  for (let index = 0; index < key.length; index += 1) {
    const code = key.charCodeAt(index);
    if (code < 33 || code > 126) throw new NativeError(400, 'invalid_idempotency_key', path);
  }
  return key;
}

function toBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  throw new NativeError(400, 'invalid_argument', 'bytes');
}

async function readText(response, path, maxBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new NativeError(502, 'response_too_large', path);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.cancel().catch(() => {});
  }
  return text;
}

function reportError(onError, error) {
  if (typeof onError !== 'function') return;
  try {
    onError(error);
  } catch {
    // 回调自身的异常不能打断重连循环
  }
}

export class NativeClient {
  #token;
  #fetch;
  #timeoutMs;
  #mediaTimeoutMs;
  #idleTimeoutMs;

  constructor({ baseUrl, token, accountId, timeoutMs = 20000, mediaTimeoutMs = 120000, idleTimeoutMs = 60000, fetchImpl = fetch } = {}) {
    if (typeof baseUrl !== 'string' || !/^https?:\/\//i.test(baseUrl)) throw new NativeError(400, 'invalid_argument', 'baseUrl');
    if (typeof token !== 'string' || token.length === 0) throw new NativeError(400, 'invalid_argument', 'token');
    if (typeof accountId !== 'string' || accountId.length === 0) throw new NativeError(400, 'invalid_argument', 'accountId');
    if (typeof fetchImpl !== 'function') throw new NativeError(400, 'invalid_argument', 'fetchImpl');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.accountId = accountId;
    this.prefix = `/accounts/${encodeURIComponent(accountId)}`;
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#mediaTimeoutMs = mediaTimeoutMs;
    this.#idleTimeoutMs = idleTimeoutMs;
  }

  // ------------------------------------------------------------------ 基础请求

  #url(path, params) {
    const url = new URL(this.baseUrl + path);
    if (params) {
      for (const [name, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === '') continue;
        url.searchParams.set(name, String(value));
      }
    }
    return url.toString();
  }

  async #readJson(response, path) {
    // 先读 body 再判状态：错误体里的 error.code 需要它
    const text = await readText(response, path, JSON_LIMIT_BYTES);
    if (!response.ok) throw new NativeError(response.status, errorCode(text, response.status), path);
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw new NativeError(502, 'invalid_response', path);
    }
    if (!isPlainObject(value)) throw new NativeError(502, 'invalid_response', path);
    return value;
  }

  async #request(method, path, { body, headers, params, timeoutMs } = {}) {
    const url = this.#url(path, params);
    // redirect: 'error' —— Native 从不发重定向，跟随会把 Authorization 送到别处
    const init = {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs ?? this.#timeoutMs),
      headers: { Authorization: `Bearer ${this.#token}`, Accept: 'application/json', ...headers },
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await this.#fetch(url, init);
    } catch (error) {
      throw networkError(error, path);
    }
    return this.#readJson(response, path);
  }

  #messagePath(messageId, itemId) {
    const path = `${this.prefix}/messages/${segment(messageId, `${this.prefix}/messages`)}`;
    if (itemId === undefined || itemId === null) return path;
    if (typeof itemId !== 'string' || !FORWARDED_ITEM_ID.test(itemId)) {
      throw new NativeError(400, 'invalid_item_id', `${path}/items`);
    }
    return `${path}/items/${itemId}`;
  }

  // ------------------------------------------------------------------ 账号 / 通讯录

  async status() {
    const path = '/status';
    const value = assertFields(await this.#request('GET', path), path, { state: 'string' });
    // 4.2.0 的 version 是对象（apiVersion / backend / version…），老版本是字符串，两种都收
    if (typeof value.version !== 'string' && !isPlainObject(value.version)) {
      throw new NativeError(502, 'invalid_response', `${path}.version`);
    }
    // 未绑定微信时 serverId 可能为 null，因此只校验类型不强制存在
    if (value.serverId !== undefined && value.serverId !== null && typeof value.serverId !== 'string') {
      throw new NativeError(502, 'invalid_response', `${path}.serverId`);
    }
    return value;
  }

  async account() {
    const path = this.prefix;
    return assertFields(await this.#request('GET', path), path, { id: 'string', authenticated: 'boolean' });
  }

  async contacts({ limit = 200, relation = 'friend', search, cursor } = {}) {
    const path = `${this.prefix}/contacts`;
    const value = await this.#request('GET', path, { params: { limit, relation, search, cursor } });
    return assertFields(value, path, { items: 'array' });
  }

  async groupInfo(threadId) {
    const path = `${this.prefix}/groups/${segment(threadId, `${this.prefix}/groups`)}`;
    return assertFields(await this.#request('GET', path), path, { roomId: 'string' });
  }

  /** 群列表：启动时先把群名拿到，群 id（群名哈希）才不会和后来的对不上。 */
  async groups({ limit = 200, cursor } = {}) {
    const path = `${this.prefix}/groups`;
    const value = await this.#request('GET', path, { params: { limit, cursor } });
    return assertFields(value, path, { items: 'array' });
  }

  /** 当前事件游标：首次启动用它跳过历史消息，别把几个月前的记录全灌给 fish-soul。 */
  async latestCursor() {
    const path = `${this.prefix}/contacts`;
    const value = await this.#request('GET', path, { params: { limit: 1 } });
    if (!isPlainObject(value)) throw new NativeError(502, 'invalid_response', path);
    return typeof value.asOfEventCursor === 'string' ? value.asOfEventCursor : '';
  }

  // ------------------------------------------------------------------ 消息读取

  async message(messageId) {
    const path = `${this.prefix}/messages/${segment(messageId, `${this.prefix}/messages`)}`;
    return assertFields(await this.#request('GET', path), path, { id: 'string' });
  }

  async threadMessages(threadId, { limit = 50, cursor } = {}) {
    const path = `${this.prefix}/threads/${segment(threadId, `${this.prefix}/threads`)}/messages`;
    const value = await this.#request('GET', path, { params: { limit, cursor } });
    return assertFields(value, path, { items: 'array' });
  }

  // ------------------------------------------------------------------ 发送

  /**
   * 提交一次发送。失败时只有「结果未知」（超时/408/429/5xx/网络错误）才用同一个 key 反查，
   * 反查本身绝不重投，避免重复发消息。
   */
  async send(body, { key } = {}) {
    const path = `${this.prefix}/sends`;
    if (!isPlainObject(body)) throw new NativeError(400, 'invalid_argument', path);
    const idempotencyKey = normalizeKey(key, path);
    try {
      const value = await this.#request('POST', path, {
        body,
        headers: { 'Idempotency-Key': idempotencyKey },
      });
      return assertFields(value, path, { id: 'string', state: 'string' });
    } catch (error) {
      if (!(error instanceof NativeError) || !isRetryableStatus(error.status)) throw error;
      const lookupPath = `${this.prefix}/sends/by-idempotency-key`;
      try {
        const found = await this.#request('GET', lookupPath, { params: { key: idempotencyKey } });
        return assertFields(found, lookupPath, { id: 'string', state: 'string' });
      } catch {
        throw new NativeError(error.status, 'submission_unknown', path);
      }
    }
  }

  async sendText(threadId, text, { mentions, quote, key } = {}) {
    const path = `${this.prefix}/sends`;
    if (typeof text !== 'string' || text.trim().length === 0) throw new NativeError(400, 'invalid_argument', path);
    const payload = { threadId: assertString(threadId, path), text };
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > TEXT_LIMIT_BYTES) throw new NativeError(400, 'text_too_large', path);
    if (quote !== undefined && quote !== null) {
      if (byteLength > QUOTE_TEXT_LIMIT_BYTES) throw new NativeError(400, 'quote_text_too_large', path);
      if (
        !isPlainObject(quote) ||
        Object.keys(quote).length !== 2 ||
        typeof quote.messageId !== 'string' ||
        quote.messageId.length === 0 ||
        typeof quote.serverId !== 'string' ||
        quote.serverId.length === 0
      ) {
        throw new NativeError(400, 'invalid_quote', path);
      }
      payload.quote = { messageId: quote.messageId, serverId: quote.serverId };
    }
    if (mentions !== undefined && mentions !== null) {
      if (!Array.isArray(mentions)) throw new NativeError(400, 'invalid_argument', path);
      payload.mentions = mentions;
    }
    return this.send(payload, { key });
  }

  async upload(bytes, { filename, contentType } = {}) {
    const path = `${this.prefix}/uploads`;
    const data = toBytes(bytes);
    const name = assertString(filename, path);
    const type = assertString(contentType, path);
    // 字段名固定为 file；交给 fetch 自己写 multipart boundary
    const form = new FormData();
    form.append('file', new Blob([data], { type }), name);
    let response;
    try {
      response = await this.#fetch(this.#url(path), {
        method: 'POST',
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#mediaTimeoutMs),
        headers: { Authorization: `Bearer ${this.#token}`, Accept: 'application/json' },
      });
    } catch (error) {
      throw networkError(error, path);
    }
    const value = await this.#readJson(response, path);
    assertFields(value, path, { id: 'string', byteLength: 'number', sha256: 'string' });
    // 上传是后续发送的引用来源，身份不符就必须失败，否则会发出错的内容
    if (value.byteLength !== data.length) throw new NativeError(502, 'invalid_response', `${path}.byteLength`);
    if (value.sha256 !== createHash('sha256').update(data).digest('hex')) {
      throw new NativeError(502, 'invalid_response', `${path}.sha256`);
    }
    return value;
  }

  async sendMedia(threadId, { kind, sourceId, key } = {}) {
    const path = `${this.prefix}/sends`;
    if (kind !== 'image' && kind !== 'voice' && kind !== 'video') throw new NativeError(400, 'invalid_media_kind', path);
    return this.send(
      { threadId: assertString(threadId, path), kind, sourceId: assertString(sourceId, path) },
      { key },
    );
  }

  async sendSticker(threadId, stickerId, { key, packId } = {}) {
    const path = `${this.prefix}/sends`;
    const source = { kind: packId ? 'pack' : 'saved', stickerId: assertString(stickerId, path) };
    if (packId !== undefined && packId !== null) source.packId = assertString(packId, path);
    return this.send({ kind: 'sticker', threadId: assertString(threadId, path), source }, { key });
  }

  async stickers() {
    const path = `${this.prefix}/custom-stickers`;
    const value = assertFields(await this.#request('GET', path), path, { items: 'array' });
    for (const [index, item] of value.items.entries()) {
      assertFields(item, `${path}.items[${index}]`, { id: 'string' });
    }
    return value;
  }

  // ------------------------------------------------------------------ 媒体

  async messageMedia(messageId, { itemId } = {}) {
    const path = `${this.#messagePath(messageId, itemId)}/media`;
    const value = assertFields(await this.#request('GET', path), path, { items: 'array' });
    for (const [index, item] of value.items.entries()) {
      assertFields(item, `${path}.items[${index}]`, { id: 'string', state: 'string' });
    }
    return value;
  }

  async transferMedia(messageId, { assetId, quality = 'original', key, itemId } = {}) {
    const path = `${this.#messagePath(messageId, itemId)}/media-transfers`;
    const payload = { messageId: assertString(messageId, path), quality };
    if (assetId !== undefined && assetId !== null) payload.assetId = assertString(assetId, path);
    // 有 key 才带幂等头（与 Python 一致：转存不是必带幂等的入口）
    const headers = key === undefined || key === null ? undefined : { 'Idempotency-Key': normalizeKey(key, path) };
    const value = await this.#request('POST', path, { body: payload, headers });
    return assertFields(value, path, { id: 'string', state: 'string' });
  }

  async job(jobId) {
    const path = `${this.prefix}/jobs/${segment(jobId, `${this.prefix}/jobs`)}`;
    return assertFields(await this.#request('GET', path), path, { id: 'string', state: 'string' });
  }

  async mediaBytes(assetId, { preview = false } = {}) {
    const path = `${this.prefix}/media/${segment(assetId, `${this.prefix}/media`)}/content`;
    const url = this.#url(path, preview ? { representation: 'preview' } : undefined);
    let response;
    try {
      response = await this.#fetch(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(this.#mediaTimeoutMs),
        headers: { Authorization: `Bearer ${this.#token}` },
      });
    } catch (error) {
      throw networkError(error, path);
    }
    if (!response.ok) {
      const text = await readText(response, path, FRAME_LIMIT_BYTES).catch(() => '');
      throw new NativeError(response.status, errorCode(text, response.status), path);
    }
    const rawLength = response.headers.get('content-length');
    let expected = null;
    if (rawLength !== null && rawLength.trim() !== '') {
      if (!/^[0-9]+$/.test(rawLength.trim())) throw new NativeError(502, 'invalid_response', `${path} content-length`);
      expected = Number(rawLength.trim());
    }
    if (!response.body) throw new NativeError(502, 'invalid_response', path);
    const reader = response.body.getReader();
    const chunks = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    const bytes = Buffer.concat(chunks);
    // Native 承诺 Content-Length，长度不符说明内容被截断，不能当成功
    if (expected !== null && bytes.length !== expected) {
      throw new NativeError(502, 'invalid_response', `${path} content-length`);
    }
    return bytes;
  }

  /** 三步取媒体：读资产 → （未就绪则）转存并轮询任务 → 下载内容。 */
  async downloadMessageMedia(messageId, { quality = 'original', itemId, assetId, timeoutMs = this.#mediaTimeoutMs, pollIntervalMs = 250 } = {}) {
    const path = `${this.#messagePath(messageId, itemId)}/media`;
    const pick = (page) => {
      if (page.items.length === 0) throw new NativeError(502, 'invalid_response', `${path}.items`);
      const asset = assetId ? page.items.find((item) => item.id === assetId) : page.items[0];
      if (!asset) throw new NativeError(404, 'media_asset_not_found', `${path}.items`);
      return asset;
    };

    let asset = pick(await this.messageMedia(messageId, { itemId }));
    if (asset.state !== 'available') {
      let current = await this.transferMedia(messageId, { assetId: asset.id, quality, itemId, key: randomUUID() });
      const jobPath = `${this.prefix}/jobs/${current.id}`;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (READY_MEDIA_STATES.has(current.state)) break;
        if (FAILED_MEDIA_STATES.has(current.state)) {
          const code = isPlainObject(current.error) && typeof current.error.code === 'string' && current.error.code
            ? current.error.code
            : 'media_unavailable';
          throw new NativeError(502, code, jobPath);
        }
        if (!PENDING_MEDIA_STATES.has(current.state)) throw new NativeError(502, 'invalid_response', `${jobPath}.state`);
        if (Date.now() >= deadline) throw new NativeError(0, 'timeout', jobPath);
        await delay(pollIntervalMs);
        current = await this.job(current.id);
      }
      // 任务完成后重新读资产，拿到真实的 id/长度，而不是拿转存前的旧元数据
      asset = pick(await this.messageMedia(messageId, { itemId }));
      if (asset.state !== 'available') throw new NativeError(502, 'media_unavailable', `${path}.items`);
    }
    const bytes = await this.mediaBytes(asset.id);
    return { bytes, asset };
  }

  // ------------------------------------------------------------------ 事件流

  /**
   * 订阅 SSE 事件流。
   *
   * 游标提交语义（务必按需使用）：
   * - 每收到一帧，先把游标记为「待提交」并交给 onEvent；
   * - onEvent 返回 true → 立即提交该帧游标；返回其它值 → 不提交（重连后会被重放）；
   * - onEvent 第二个参数是 { commit }，异步处理完可手动提交这一帧；
   * - 句柄上的 commit() 提交「最近一帧」的游标。
   * 断线重连一律使用已提交的游标。
   *
   * 返回 { cursor, commit, stop, done }：done 在停止后 resolve；遇到不可恢复错误（如 410）时 reject，
   * 同时也会先调用 onError。
   */
  subscribeEvents({ after = '0', onEvent, onError, signal } = {}) {
    const streamPath = `${this.prefix}/events/stream`;
    if (typeof onEvent !== 'function') throw new NativeError(400, 'invalid_argument', streamPath);
    assertCursor(after, streamPath, 400, 'invalid_cursor');
    const state = { committed: after, latest: after, stopped: false, control: new AbortController() };
    const handle = {
      get cursor() {
        return state.committed;
      },
      commit: () => {
        state.committed = state.latest;
      },
      stop: () => {
        if (state.stopped) return;
        state.stopped = true;
        state.control.abort();
      },
      done: null,
    };
    if (signal) {
      if (signal.aborted) handle.stop();
      else signal.addEventListener('abort', handle.stop, { once: true });
    }
    handle.done = this.#consumeEvents(state, onEvent, onError, streamPath);
    // 调用方可能只关心 onError，不 await done；这里吞掉拒绝，await done 时仍能拿到原因
    handle.done.catch(() => {});
    return handle;
  }

  async #consumeEvents(state, onEvent, onError, streamPath) {
    let backoffMs = 1000;
    while (!state.stopped) {
      let progressed = false;
      try {
        progressed = await this.#streamOnce(state, onEvent, streamPath);
      } catch (error) {
        if (state.stopped) break;
        reportError(onError, error);
        // 410（游标过期）等不可重试错误必须停下来，绝不偷偷跳到最新位置
        if (!(error instanceof NativeError) || !isRetryableStatus(error.status)) throw error;
      }
      if (state.stopped) break;
      // 有进展就重置退避；但每次重连前都要等一等，避免服务端立刻关流时打成忙循环
      if (progressed) backoffMs = 1000;
      try {
        await delay(backoffMs, undefined, { signal: state.control.signal });
      } catch {
        break;
      }
      backoffMs = Math.min(backoffMs * 2, 30000);
    }
  }

  async #streamOnce(state, onEvent, streamPath) {
    const cursor = state.committed;
    const connection = new AbortController();
    let idleExpired = false;
    let idleTimer = null;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      // 服务端心跳约 45s；60s 收不到任何字节就自己重连
      idleTimer = setTimeout(() => {
        idleExpired = true;
        connection.abort();
      }, this.#idleTimeoutMs);
    };
    const onStop = () => connection.abort();
    state.control.signal.addEventListener('abort', onStop, { once: true });
    armIdle();
    try {
      let response;
      try {
        response = await this.#fetch(this.#url(streamPath, { after: cursor }), {
          method: 'GET',
          redirect: 'error',
          signal: connection.signal,
          headers: {
            Authorization: `Bearer ${this.#token}`,
            Accept: 'text/event-stream',
            'Last-Event-ID': cursor,
            'Cache-Control': 'no-cache',
          },
        });
      } catch (error) {
        if (state.stopped) return false;
        if (idleExpired) throw new NativeError(0, 'timeout', streamPath);
        throw networkError(error, streamPath);
      }
      if (!response.ok) {
        const text = await readText(response, streamPath, FRAME_LIMIT_BYTES).catch(() => '');
        throw new NativeError(response.status, errorCode(text, response.status), streamPath);
      }
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.toLowerCase().startsWith('text/event-stream')) {
        throw new NativeError(502, 'invalid_response', `${streamPath} content-type`);
      }
      if (!response.body) throw new NativeError(502, 'invalid_response', streamPath);

      const decoder = new TextDecoder('utf-8', { fatal: true });
      const reader = response.body.getReader();
      let buffer = '';
      let dataLines = [];
      let frameEvent = '';
      let frameId = '';
      let frameBytes = 0;
      let progressed = false;

      const dispatchFrame = async () => {
        let value;
        try {
          value = JSON.parse(dataLines.join('\n'));
        } catch {
          throw new NativeError(502, 'invalid_response', `${streamPath} data`);
        }
        if (!isPlainObject(value)) throw new NativeError(502, 'invalid_response', `${streamPath} data`);
        if (frameEvent === 'error') {
          const code = isPlainObject(value.error) && typeof value.error.code === 'string' && value.error.code
            ? value.error.code
            : 'event_stream_error';
          throw new NativeError(code === 'event_cursor_expired' ? 410 : 502, code, streamPath);
        }
        const frameCursor = value.cursor === undefined ? frameId : value.cursor;
        assertCursor(frameCursor, `${streamPath} cursor`, 502, 'invalid_response');
        // id 与 data.cursor 不一致说明帧拼装错位，按协议错误处理
        if (frameId && frameCursor !== frameId) throw new NativeError(502, 'invalid_response', `${streamPath} id`);
        if (typeof value.kind !== 'string' || value.kind.length === 0) throw new NativeError(502, 'invalid_response', `${streamPath} kind`);
        if (!isPlainObject(value.data)) throw new NativeError(502, 'invalid_response', `${streamPath} data`);

        const event = { cursor: frameCursor, kind: value.kind, data: value.data };
        state.latest = frameCursor;
        const decided = await onEvent(event, {
          commit: () => {
            state.committed = frameCursor;
          },
        });
        if (decided === true) state.committed = frameCursor;
      };

      try {
        for (;;) {
          let chunk;
          try {
            chunk = await reader.read();
          } catch (error) {
            if (state.stopped) return progressed;
            if (idleExpired) throw new NativeError(0, 'timeout', streamPath);
            throw networkError(error, streamPath);
          }
          if (chunk.done) break;
          armIdle();
          try {
            buffer += decoder.decode(chunk.value, { stream: true });
          } catch {
            throw new NativeError(502, 'invalid_response', `${streamPath} encoding`);
          }
          let index = buffer.indexOf('\n');
          while (index !== -1) {
            let line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if (line === '') {
              if (dataLines.length > 0) {
                await dispatchFrame();
                progressed = true;
              }
              dataLines = [];
              frameEvent = '';
              frameId = '';
              frameBytes = 0;
            } else if (line.startsWith(':')) {
              // 心跳注释，不参与帧内容
            } else {
              frameBytes += Buffer.byteLength(line, 'utf8') + 1;
              if (frameBytes > FRAME_LIMIT_BYTES) throw new NativeError(502, 'invalid_response', `${streamPath} frame`);
              const colon = line.indexOf(':');
              const field = colon === -1 ? line : line.slice(0, colon);
              let fieldValue = colon === -1 ? '' : line.slice(colon + 1);
              if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);
              if (field === 'data') dataLines.push(fieldValue);
              else if (field === 'event') frameEvent = fieldValue;
              else if (field === 'id') frameId = fieldValue;
            }
            index = buffer.indexOf('\n');
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
      // 没拼完的帧直接丢弃：重连时会从已提交游标重放
      return progressed;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      state.control.signal.removeEventListener('abort', onStop);
      connection.abort();
    }
  }
}
