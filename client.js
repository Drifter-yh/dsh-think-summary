/**
 * dsh-think-summary · Client 半部
 *
 * 形态：官方 Client 模块（window.__ModuleLoader__.load + lazy factory）。
 *
 * 把摘要放在原生思考的折叠预览。每段思考结束即向宿主请求摘要，
 * 原生展开和官方翻译继续渲染完整思考。
 */

window.__ModuleLoader__.load({
  id: '@drifter-yh/dsh-think-summary',

  factory(require) {
    const React = require('react');
    const h = React.createElement;
    let createPortal;
    try { ({ createPortal } = require('react-dom')); } catch { /* 旧客户端仍使用摘要槽位 */ }

    const ROUTE = 'dsh-think-summary';
    const REASONING_COMPLETIONS = 'think-summary-reasoning-completions';
    const MIN_CHARS = 160;
    /** 应急开关：localStorage 里设 'dsh-think-summary.enabled' = 'false' 即可让本页不再请求摘要。 */
    const LOCAL_DISABLED = (() => {
      try {
        return typeof window !== 'undefined' && window.localStorage
          ? window.localStorage.getItem('dsh-think-summary.enabled') === 'false'
          : false;
      } catch { return false; }
    })();
    /** 只给「最近」的步骤做摘要：打开历史会话时不做全量回填，免得白花钱。 */
    const RECENT_MS = 3 * 60 * 60 * 1000;
    /**
     * 滑动窗口限速：窗口内最多 RATE_LIMIT 次请求。
     * 不用「单页生命周期总数」是因为桌面窗口常开一整天，总数上限会用光且再也恢复不了；
     * 窗口滑过去就自动恢复，既不会饿死，也不会无限打。
     */
    const RATE_WINDOW_MS = 10 * 60 * 1000;
    const RATE_LIMIT = 60;
    /** 被限速挡下后，隔多久自动再试一次。 */
    const RATE_RETRY_MS = 60 * 1000;
    /** 宿主明确说「这段不做」（预算用尽/关闭）后，同样内容在这段时间内不再重试。 */
    const SUPPRESS_TTL = 10 * 60 * 1000;
    /** 同时在飞的请求上限。 */
    const MAX_PARALLEL = 3;
    /** 「摘要已暂停」的悬浮说明。 */
    const PAUSED_HINTS = {
      'rate-limited': '请求太频繁，等窗口滑过去会自动恢复',
      budget: '本会话的摘要次数已达上限',
      'budget-total': '进程级摘要次数已达上限',
      disabled: '摘要在宿主配置里已关闭',
    };

    /* ------------------------------------------------------------------ *
     * 文本工具（与出厂 reasoning-text.js 同构）
     * ------------------------------------------------------------------ */
    function asText(value) {
      return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
    }

    function reasoningText(text) {
      if (text[0] !== '<') return text;
      const opening = '<signature>';
      if (opening.startsWith(text)) return '';
      if (!text.startsWith(opening)) return text;
      const end = text.indexOf('</signature>', 11);
      if (end === -1) return '';
      let start = end + 12;
      while (start < text.length) {
        if (text[start] === '\n') start += 1;
        else if (text[start] === '\r' && text[start + 1] === '\n') start += 2;
        else break;
      }
      return text.slice(start);
    }

    function visibleReasoningText(value) {
      const raw = asText(value);
      const text = reasoningText(raw);
      return text !== raw && text.trim() === '' ? null : text;
    }

    function firstLine(text) {
      const newline = text.indexOf('\n');
      return newline === -1 ? text : text.slice(0, newline);
    }

    function latestCompletedParagraphFirstLine(text) {
      let summary = '';
      let paragraphStart = 0;
      const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
      for (;;) {
        const nextParagraph = separator.exec(text);
        const paragraphEnd = nextParagraph === null
          ? text.length
          : nextParagraph.index + nextParagraph[0].indexOf('\n');
        const newline = text.indexOf('\n', paragraphStart);
        if (newline !== -1 && newline <= paragraphEnd) {
          const candidate = text.slice(paragraphStart, newline).trim();
          if (candidate !== '') summary = candidate;
        }
        if (nextParagraph === null) return summary;
        paragraphStart = nextParagraph.index + nextParagraph[0].length;
      }
    }

    /** 32 位 FNV-1a：够做缓存键，不追求密码学强度。 */
    function fingerprint(text) {
      let hash = 0x811c9dc5;
      for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return `${text.length.toString(36)}-${hash.toString(36)}`;
    }

    /* ------------------------------------------------------------------ *
     * 摘要获取（本地缓存 + 并发去重 + 滑动窗口限速）
     * ------------------------------------------------------------------ */
    const SUMMARY_CACHE = new Map();      // fingerprint -> bullets[]
    const SUMMARY_PENDING = new Map();    // fingerprint -> { refs, controller, promise }
    const SUMMARY_FAILED = new Map();     // fingerprint -> timestamp（真失败，短期内不重试）
    const SUMMARY_SUPPRESSED = new Map(); // fingerprint -> timestamp（宿主明确说「不做」）
    const requestTimes = [];              // 滑动窗口内的请求时间戳
    const FAILURE_TTL = 10 * 60 * 1000;
    let active = 0;
    const waiters = [];
    let consecutiveFailures = 0;
    let circuitOpenUntil = 0;

    /** 滑动窗口限速：窗口内到顶就本次不发起（不排队、不计失败，窗口滑过自动恢复）。 */
    function takeRateSlot() {
      const now = Date.now();
      while (requestTimes.length > 0 && now - requestTimes[0] >= RATE_WINDOW_MS) requestTimes.shift();
      if (requestTimes.length >= RATE_LIMIT) return false;
      requestTimes.push(now);
      return true;
    }

    /** 简单并发闸门：超出并发上限的请求排队，不并发打爆宿主。 */
    function schedule(task) {
      return new Promise((resolve, reject) => {
        const run = () => {
          active += 1;
          task().then(resolve, reject).finally(() => {
            active -= 1;
            const next = waiters.shift();
            if (next !== undefined) next();
          });
        };
        if (active < MAX_PARALLEL) run();
        else waiters.push(run);
      });
    }

    function abortError() {
      try { return new DOMException('aborted', 'AbortError'); } catch { /* 老环境没有 DOMException */ }
      const error = new Error('aborted');
      error.name = 'AbortError';
      return error;
    }

    /**
     * 取消无人等待的排队项。已经发出的请求继续完成，以便输入区和回复末尾
     * 交接时复用同一次请求及其缓存。
     */
    function watchAbort(entry, signal) {
      if (signal === undefined || signal === null || typeof signal.addEventListener !== 'function') return () => {};
      const onAbort = () => {
        entry.refs -= 1;
        if (entry.refs <= 0 && !entry.started) entry.controller.abort();
      };
      if (signal.aborted) { onAbort(); return () => {}; }
      signal.addEventListener('abort', onAbort, { once: true });
      return () => { signal.removeEventListener('abort', onAbort); };
    }

    /** 建一次在途请求；同一个指纹的所有调用方共享它。 */
    function createEntry(key, text, sessionId) {
      const controller = new AbortController();
      const entry = { refs: 0, started: false, controller, promise: null };
      const url = new URL(`${ROUTE}/summarize`, document.baseURI).href;
      entry.promise = schedule(() => {
        if (controller.signal.aborted) return Promise.reject(abortError());
        entry.started = true;
        return fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, sessionId }),
          signal: controller.signal,
        })
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((payload) => {
            const bullets = Array.isArray(payload && payload.bullets) ? payload.bullets : null;
            if (bullets === null || bullets.length === 0) {
              const reason = payload && typeof payload.skipped === 'string' ? payload.skipped : 'empty';
              if (reason === 'empty') throw new Error('模型没有产出可用的要点');
              // 宿主已经明确「这段不做」：记下来，别让重新挂载反复打。
              SUMMARY_SUPPRESSED.set(key, Date.now());
              return { bullets: null, skipped: reason };
            }
            SUMMARY_CACHE.set(key, bullets);
            return { bullets, cached: false };
          })
          .then((result) => {
            consecutiveFailures = 0;
            return result;
          }, (error) => {
            const message = error && typeof error.message === 'string' ? error.message : '';
            // 取消、限速、已抑制、已缓存失败、熔断：都不算真失败，不该把它们计进熔断。
            const ignored = (error && error.name === 'AbortError')
              || message === 'suppressed'
              || message === 'rate-limited'
              || message === 'cached-failure'
              || message === 'circuit-open';
            if (!ignored) {
              SUMMARY_FAILED.set(key, Date.now());
              consecutiveFailures += 1;
              if (consecutiveFailures >= 5) circuitOpenUntil = Date.now() + 60 * 1000;
            }
            throw error;
          });
      }).finally(() => {
        if (SUMMARY_PENDING.get(key) === entry) SUMMARY_PENDING.delete(key);
      });
      return entry;
    }

    function summarize(text, sessionId, signal) {
      const key = fingerprint(text);
      const cached = SUMMARY_CACHE.get(key);
      if (cached !== undefined) return Promise.resolve({ bullets: cached, cached: true });

      const failedAt = SUMMARY_FAILED.get(key);
      if (failedAt !== undefined && Date.now() - failedAt < FAILURE_TTL) {
        return Promise.reject(new Error('cached-failure'));
      }

      const suppressedAt = SUMMARY_SUPPRESSED.get(key);
      if (suppressedAt !== undefined && Date.now() - suppressedAt < SUPPRESS_TTL) {
        return Promise.reject(new Error('suppressed'));
      }

      if (Date.now() < circuitOpenUntil) return Promise.reject(new Error('circuit-open'));

      let entry = SUMMARY_PENDING.get(key);
      if (entry === undefined || entry.controller.signal.aborted) {
        if (!takeRateSlot()) return Promise.reject(new Error('rate-limited'));
        entry = createEntry(key, text, sessionId);
        SUMMARY_PENDING.set(key, entry);
      }
      entry.refs += 1;
      const detach = watchAbort(entry, signal);
      return entry.promise.then(
        (value) => { detach(); return value; },
        (error) => { detach(); throw error; },
      );
    }

    /* ------------------------------------------------------------------ *
     * 样式
     * ------------------------------------------------------------------ */
    const CSS = `
.ts-root{margin:4px 0;padding:4px 8px;border-left:2px solid var(--dsw-alias-border-secondary,#8886);
  color:var(--dsw-alias-label-secondary,#8b8f96);font-size:13px;line-height:20px}
.ts-head{font-weight:500}
summary.ts-head{cursor:pointer}
.ts-progress{max-height:12rem;overflow:auto}
.ts-step{margin:4px 0}
.ts-meta{font-size:12px;opacity:.8}
.ts-lines{margin:0;padding-left:1.4em;color:var(--dsw-alias-label-primary,inherit)}
.ts-preview{opacity:.72;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ts-inline{min-width:0;margin-inline-start:.5em;overflow:hidden;pointer-events:none;
  color:var(--dsw-alias-label-primary,inherit);font-weight:400;text-align:start}
.ts-inline-text{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ts-inline[data-marquee] .ts-inline-text{overflow:visible;text-overflow:clip}
[data-variant=think][data-expanded] .ts-inline,button[data-turn-process][aria-expanded=true] .ts-inline{display:none}
[data-variant=think]:not([data-expanded]):has(.ts-inline) [data-shimmer-decoration],
[data-variant=think]:not([data-expanded]):has(.ts-inline) [data-shimmer-decoration]+span{display:none}
`;

    function ensureStyles() {
      const id = '@drifter-yh/dsh-think-summary/style';
      if (typeof document === 'undefined') return;
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(id)}]`) !== null) return;
      const tag = document.createElement('style');
      tag.dataset.plugin = '@drifter-yh/dsh-think-summary';
      tag.dataset.pluginCss = id;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    /* ------------------------------------------------------------------ *
     * 思考行
     * ------------------------------------------------------------------ */
    function useSummary({ text, running, sessionId, startedAt }) {
      const [state, setState] = React.useState({ status: 'idle', bullets: null });
      /** 被限速而暂停时，隔一阵自动重试；否则「暂停」会一直挂到重新挂载为止。 */
      const [attempt, setAttempt] = React.useState(0);

      React.useEffect(() => {
        if (LOCAL_DISABLED) return undefined;
        if (running) return undefined;
        if (text.trim().length < MIN_CHARS) return undefined;
        if (typeof startedAt === 'number' && startedAt > 0 && Date.now() - startedAt > RECENT_MS) return undefined;
        let alive = true;
        let retry = null;
        const controller = new AbortController();
        setState((current) => (current.status === 'ok' || current.status === 'paused'
          ? current
          : { status: 'loading', bullets: null }));
        summarize(text, sessionId, controller.signal).then(
          (result) => {
            if (!alive) return;
            if (result.bullets === null) setState({ status: 'paused', bullets: null, reason: result.skipped });
            else setState({ status: 'ok', bullets: result.bullets, text });
          },
          (error) => {
            if (!alive) return;
            const message = error && typeof error.message === 'string' ? error.message : '';
            // 限速是「暂时不做」，不是「做失败」：行内标为暂停，等下自动再试。
            if (message === 'rate-limited') {
              setState({ status: 'paused', bullets: null, reason: message });
              retry = setTimeout(() => { if (alive) setAttempt((value) => value + 1); }, RATE_RETRY_MS);
            } else {
              setState({ status: 'error', bullets: null });
            }
          },
        );
        return () => {
          alive = false;
          controller.abort();
          if (retry !== null) clearTimeout(retry);
        };
      }, [text, running, sessionId, startedAt, attempt]);

      return state;
    }

    function SummaryRow(props) {
      const { text, running } = props;
      const state = useSummary(props);
      const preview = React.useMemo(
        () => (running ? latestCompletedParagraphFirstLine(text) : firstLine(text)).replaceAll('**', ''),
        [text, running],
      );

      const status = running ? '思考中'
        : state.status === 'loading' ? '整理中'
        : state.status === 'paused' ? '摘要已暂停'
        : state.status === 'error' ? '摘要暂不可用'
        : null;
      const hint = state.status === 'paused' ? PAUSED_HINTS[state.reason] : undefined;

      return h('div', null,
        status === null ? null : h('div', { className: 'ts-meta', title: hint, role: 'status' }, status),
        !running && state.status === 'ok'
          ? h('ul', { className: 'ts-lines' }, state.bullets.map((line, index) => h('li', { key: index }, line)))
          : preview === '' ? null : h('div', { className: 'ts-preview' }, preview));
    }

    function stepsForTurn(snapshot, turn) {
      if (turn === undefined) return [];
      return snapshot.locations.getTurn(turn)
        .map((key) => snapshot.nodes.get(key))
        .filter((node) => node?.kind === 'assistant-step');
    }

    function sameSteps(previous, next) {
      return previous.length === next.length && previous.every((node, index) => node === next[index]);
    }

    // Chat marks the last block as streaming until another block begins. The
    // block-end event lets us start summarizing while the answer is still absent.
    function recordCompletion(previous, { event }) {
      if (event.type === 'llm/retry') return new Set();
      if (event.type !== 'assistant/live-chunk') return previous;
      const text = visibleReasoningText(event.data.chunk.block.text);
      return text === null || previous.has(text) ? previous : new Set(previous).add(text);
    }

    const completionDefinition = {
      kind: REASONING_COMPLETIONS,
      target: 'chat',
      match(event) {
        const chunk = event.type === 'assistant/live-chunk' ? event.data.chunk : undefined;
        if (event.type !== 'step/start' && event.type !== 'llm/retry'
          && (chunk?.type !== 'block-end' || chunk.block.type !== 'reasoning')) return null;
        return { id: `${event.data.turn}:${event.data.step}`, role: event.type === 'step/start' ? 'start' : 'update' };
      },
      start: () => new Set(),
      update: ({ state }, match) => recordCompletion(state, match),
      publication: ({ event }) => event.type === 'step/start' ? 'none' : 'immediate',
      buildLocationData({ matches, state }, scope, previous) {
        if (scope !== 'step' || matches.length === 0) return null;
        const { turn, step } = matches[0].event.data;
        const value = state ?? matches.reduce(recordCompletion, new Set());
        if (previous?.value === value) return previous;
        return { kind: 'step', turn, step, key: REASONING_COMPLETIONS, value };
      },
      buildViewNode: () => null,
    };

    const CONVERSATION = '[data-conversation-content]';

    function inlineTargets(root) {
      const targets = [];
      for (const seat of root.querySelectorAll('[data-chat-flow-kind="assistant-step"][data-chat-node-key]')) {
        if (seat.closest(CONVERSATION) !== root) continue;
        const rows = seat.querySelectorAll('[data-variant="think"]');
        rows.forEach((row, index) => {
          const disclosure = row.querySelector('[data-disclosure-row][aria-expanded]');
          if (disclosure === null) return;
          const preview = disclosure.querySelector?.('[data-shimmer-decoration]')?.parentElement;
          targets.push({
            nodeKey: seat.dataset.chatNodeKey, index, count: rows.length, target: preview ?? disclosure,
          });
        });
      }
      for (const button of root.querySelectorAll('button[data-turn-process][aria-expanded]')) {
        if (button.closest(CONVERSATION) !== root) continue;
        targets.push({ turn: Number(button.dataset.turnProcess), target: button });
      }
      return targets;
    }

    function useInlineTargets(ref, sessionId) {
      const [targets, setTargets] = React.useState([]);
      React.useEffect(() => {
        const root = ref.current?.closest(CONVERSATION);
        if (root == null) return undefined;
        const scan = () => {
          const next = inlineTargets(root);
          setTargets((previous) => previous.length === next.length && previous.every((entry, index) => {
            const candidate = next[index];
            return entry.target === candidate.target && entry.nodeKey === candidate.nodeKey
              && entry.index === candidate.index && entry.count === candidate.count && entry.turn === candidate.turn;
          }) ? previous : next);
        };
        let frame;
        const observer = new MutationObserver(() => {
          if (frame !== undefined) return;
          frame = requestAnimationFrame(() => { frame = undefined; scan(); });
        });
        observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-chat-node-key'] });
        scan();
        return () => {
          observer.disconnect();
          if (frame !== undefined) cancelAnimationFrame(frame);
        };
      }, [ref, sessionId]);
      return targets;
    }

    function reasoningBlocks(data) {
      return data.blocks.flatMap((block, index) => {
        if (block.kind !== 'reasoning') return [];
        const text = visibleReasoningText(block.text);
        return text?.trim() ? [{ index, text }] : [];
      });
    }

    function inlineReasoning(target, value) {
      if (target.turn !== undefined) {
        for (let index = (value?.steps.length ?? 0) - 1; index >= 0; index -= 1) {
          const data = value.steps[index].data.get('assistant-step');
          const last = data && reasoningBlocks(data).findLast(({ text }) => text.trim().length >= MIN_CHARS);
          if (last !== undefined && last !== null) return { text: last.text, running: false, startedAt: data.time };
        }
        return null;
      }
      if (value?.kind !== 'assistant-step') return null;
      const { data, location } = value;
      const blocks = reasoningBlocks(data);
      if (blocks.length !== target.count) return null;
      const { text, index } = blocks[target.index];
      if (text.trim().length < MIN_CHARS) return null;
      const completed = location?.kind === 'step' && location.step.data.get(REASONING_COMPLETIONS)?.has(text);
      const running = data.status === 'running' && index === data.blocks.length - 1 && !completed;
      return { text, running, startedAt: data.time };
    }

    function InlineMarquee({ text }) {
      const ref = React.useRef(null);
      React.useEffect(() => {
        const viewport = ref.current;
        // Keep the native disclosure as the pointer and click target of the portaled text.
        const control = viewport?.closest('[data-disclosure-row][aria-expanded],button[data-turn-process][aria-expanded]');
        const label = viewport?.firstElementChild;
        if (control == null || typeof label?.animate !== 'function') return undefined;

        const listeners = new AbortController();
        let timer;
        let animation;
        const reset = () => {
          clearTimeout(timer);
          animation?.cancel();
          animation = undefined;
          delete viewport.dataset.marquee;
        };
        const start = (event) => {
          if (event.pointerType === 'touch') return;
          timer = setTimeout(() => {
            const width = viewport.clientWidth;
            const distance = label.scrollWidth - width;
            if (width === 0 || distance <= 0) return;
            viewport.dataset.marquee = '';
            animation = label.animate(
              [{ transform: 'translateX(0)' }, { transform: `translateX(-${distance}px)` }],
              { duration: distance * 1000 / 48, fill: 'forwards' },
            );
          }, 300);
        };
        control.addEventListener('pointerenter', start, { signal: listeners.signal });
        control.addEventListener('pointerleave', reset, { signal: listeners.signal });
        control.addEventListener('click', reset, { signal: listeners.signal, capture: true });
        return () => {
          listeners.abort();
          reset();
        };
      }, [text]);
      return h('span', { ref, className: 'ts-inline', 'data-think-summary': 'inline' },
        h('span', { className: 'ts-inline-text' }, text));
    }

    function InlinePreview(props) {
      const state = useSummary(props);
      if (props.running || state.status !== 'ok' || state.text !== props.text) return null;
      return h(InlineMarquee, { text: state.bullets.join(' ') });
    }

    function InlineDock({ sessionId, useChat }) {
      return h(InlineConversation, { key: sessionId, sessionId, useChat });
    }

    function InlineConversation({ sessionId, useChat }) {
      const ref = React.useRef(null);
      const targets = useInlineTargets(ref, sessionId);
      const values = useChat((snapshot) => targets.map((target) => target.turn === undefined
        ? snapshot.nodes.get(target.nodeKey)
        : snapshot.timeline.turns.get(target.turn)), sameSteps);
      return h(React.Fragment, null,
        h('span', { ref, hidden: true }),
        targets.map((target, index) => {
          const reasoning = inlineReasoning(target, values[index]);
          if (reasoning === null) return null;
          const key = target.turn === undefined ? `${target.nodeKey}:${target.index}` : `turn:${target.turn}`;
          return createPortal(h(InlinePreview, { ...reasoning, sessionId }), target.target, `${sessionId}:${key}`);
        }));
    }

    function SummaryPanel({ steps, sessionId, history }) {
      const groups = steps.map(({ key, data }) => {
        const { blocks, step, status, time } = data;
        const tail = status === 'running'
          ? blocks.findLastIndex((block) => block.kind === 'text'
            || (block.kind === 'reasoning' && visibleReasoningText(block.text) !== null))
          : -1;
        const rows = blocks.flatMap((block, index) => {
          if (block.kind !== 'reasoning') return [];
          const text = visibleReasoningText(block.text);
          const running = index === tail;
          if (!text?.trim() || (!running && text.trim().length < MIN_CHARS)) return [];
          return h(SummaryRow, { key: index, text, running, sessionId, startedAt: time });
        });
        if (rows.length === 0) return null;
        return h('div', { key: `${sessionId}:${key}`, className: 'ts-step' },
          h('div', { className: 'ts-meta' }, `步骤 ${step}`), rows);
      }).filter(Boolean);
      if (groups.length === 0) return null;

      return h(history ? 'details' : 'section', {
        className: history ? 'ts-root' : 'ts-root ts-progress',
        'data-think-summary': history ? 'history' : 'progress',
      }, h(history ? 'summary' : 'div', { className: 'ts-head' }, '思考摘要'), groups);
    }

    function ProgressDock({ session, useChat, sessionId }) {
      const steps = useChat((snapshot) => {
        const turn = snapshot.timeline.turnOrder.at(-1);
        return session.running ? stepsForTurn(snapshot, turn) : [];
      }, sameSteps);
      return h(SummaryPanel, { steps, sessionId, history: false });
    }

    function TurnTail({ turn, useChat, sessionId }) {
      const steps = useChat((snapshot) => stepsForTurn(snapshot, turn.turn), sameSteps);
      return h(SummaryPanel, { steps, sessionId, history: true });
    }

    /* ------------------------------------------------------------------ *
     * 插件注册
     * ------------------------------------------------------------------ */
    return {
      inject: ['slots', 'uiConversation'],

      apply(ctx) {
        if (typeof ctx.slots?.inject !== 'function' || typeof ctx.slots?.register !== 'function') {
          console.warn('[@drifter-yh/dsh-think-summary] 缺少 slots 服务，插件不生效');
          return;
        }
        if (LOCAL_DISABLED) return;
        ensureStyles();

        const inline = typeof createPortal === 'function' && typeof MutationObserver === 'function'
          && typeof ctx.uiConversation?.events?.register === 'function';
        if (inline) ctx.uiConversation.events.register(completionDefinition);
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'think-summary', order: 10,
        }, inline ? InlineDock : ProgressDock));
        if (inline) return;
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail', id: 'think-summary', order: 10,
        }, TurnTail));
      },
    };
  },
});
