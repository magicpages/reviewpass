import { Agent, fetch as undiciFetch } from 'undici';
import { claudeCodeCall, ClaudeAuthError, ClaudeLimitError, splitMessages, type ClaudeCodeResult } from './claude-code.js';
import { ClaudeTokenPool, defaultStatePath, parseTokens } from './claude-tokens.js';
import { fallbackFromEnv } from './fallback.js';
import { apiKey, envAny, type ReviewpassConfig } from '../config/index.js';

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

interface ChatChoice {
  message: {
    content: string | null;
    // Three names for one thing. `reasoning_content` is DeepSeek's and the one
    // OpenRouter passes through; Ollama calls it `thinking`; others say
    // `reasoning`. Reading only the first makes a model that answered look like
    // a model that returned nothing.
    reasoning_content?: string | null;
    reasoning?: string | null;
    thinking?: string | null;
  };
  finish_reason: string;
}
interface ChatResponse {
  choices: ChatChoice[];
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface CallOptions {
  schema?: object;
  schemaName?: string;
  maxTokens?: number;
  temperature?: number;
  model?: string;
  /** This call's `reasoning_effort`, overriding the configured one. */
  reasoningEffort?: string;
}

export interface CallResult<T> {
  value: T;
  reasoning: string;
  /** Why the model stopped: `stop`, `length`, or whatever the server says. */
  finishReason?: string;
  promptTokens: number;
  completionTokens: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** ~4 chars per token is close enough for budgeting, and needs no tokenizer. */
export const estimateTokens = (s: string) => Math.ceil(s.length / 4);

/**
 * The messages with the schema written into the system prompt, for an endpoint
 * that will only promise `json_object`.
 *
 * `json_object` guarantees some JSON, not this JSON. With the grammar gone and
 * nothing in its place a model answers in a shape of its own: measured on an
 * endpoint that refuses strict mode for most of its models, four of five
 * returned findings without `start_line` and `end_line`. The pipeline reads
 * those as drift and drops them, so a review that found real defects reports
 * a clean file.
 */
export function withSchema(messages: ChatMessage[], schema: object): ChatMessage[] {
  const note = 'Respond with a single JSON object that matches this JSON Schema exactly, '
    + `including every required key:\n${JSON.stringify(schema)}`;
  const i = messages.findIndex((m) => m.role === 'system');
  if (i === -1) return [{ role: 'system', content: note }, ...messages];
  return messages.map((m, j) => (j === i ? { ...m, content: `${m.content}\n\n${note}` } : m));
}
/**
 * The transport the model request goes through, with limits that follow the
 * configuration.
 *
 * Node's global `fetch` is undici, whose default `headersTimeout` is 300s and
 * is not reachable from anything the caller passes. So `requestTimeoutMs` was
 * never the timeout that applied: an endpoint slower than five minutes to
 * produce response headers failed as `TypeError: fetch failed` long before the
 * configured abort could fire, and raising the setting changed nothing. The
 * request is not streaming (the reply is read with `res.json()`), so the server
 * sends no headers until it has finished generating — which made that default a
 * cap on total generation time, and made a slow local endpoint unusable.
 *
 * Going through undici directly is what lets the configured value apply. The
 * agent is held for the life of the client; undici unrefs idle sockets, so it
 * does not keep the process alive.
 */
export function modelTransport(requestTimeoutMs: number): Agent {
  return new Agent({ headersTimeout: requestTimeoutMs, bodyTimeout: requestTimeoutMs });
}

export class ModelClient {
  private totalPrompt = 0;
  private totalCompletion = 0;
  /** Round-robin cursor over the replica list. */
  private next = 0;

  private readonly transport: Agent;

  /** `key` supplies the bearer token: the review's API key unless this client is the fallback. */
  constructor(private cfg: ReviewpassConfig, private readonly key: () => string | undefined = apiKey) {
    this.transport = modelTransport(cfg.model.requestTimeoutMs);
  }

  /**
   * The endpoints to spread work over. Replicas are independent servers holding
   * the same model, so any of them can serve any request.
   */
  private get replicas(): string[] {
    const list = this.cfg.model.endpoints?.length ? this.cfg.model.endpoints : [this.cfg.model.endpoint];
    return list;
  }

  private pickEndpoint(): string {
    const list = this.replicas;
    const url = list[this.next % list.length]!;
    this.next++;
    return url;
  }

  /** Set when REVIEWPASS_CLAUDE_TOKENS names tokens; otherwise the CLI's own sign-in is used. */
  private tokenPool?: ClaudeTokenPool | null;

  private get pool(): ClaudeTokenPool | null {
    if (this.tokenPool === undefined) {
      const tokens = parseTokens(envAny('CLAUDE_TOKENS'));
      this.tokenPool = tokens.length
        ? new ClaudeTokenPool(tokens, envAny('CLAUDE_TOKEN_STATE') ?? defaultStatePath())
        : null;
    }
    return this.tokenPool;
  }

  /** Set from REVIEWPASS_FALLBACK_* on first need; null when none is configured. */
  private fallbackClient?: ModelClient | null;
  /** The fallback model's name once any call of this review went to it. */
  private fellBackTo?: string;

  private get fallback(): ModelClient | null {
    if (this.fallbackClient === undefined) {
      const f = fallbackFromEnv(this.cfg);
      this.fallbackClient = f ? new ModelClient(f.config, () => f.key) : null;
    }
    return this.fallbackClient;
  }

  /**
   * The fallback model, if any call of this review used it: the review says so,
   * since its findings then come from a different model than the configured one.
   */
  get fallbackModel(): string | undefined {
    return this.fellBackTo;
  }

  /**
   * A Claude call, or the fallback's when the subscription is spent. Only a usage
   * limit hands over - with a token pool, that means every token is at its limit
   * or rejected. Each call asks the pool again, so a token that resets mid-review
   * takes the next call back. The fallback model replaces the Claude one this
   * call named, and its own effort replaces Claude's.
   */
  private async viaClaudeOrFallback(messages: ChatMessage[], opts: CallOptions): Promise<CallResult<string>> {
    try {
      return await this.viaClaudeCode(messages, opts);
    } catch (err) {
      if (!(err instanceof ClaudeLimitError)) throw err;
      const fallback = this.fallback;
      if (!fallback) throw err;
      if (!this.fellBackTo) {
        this.fellBackTo = fallback.cfg.model.name;
        console.error(`  ${err.message.slice(0, 160)}; reviewing with ${this.fellBackTo} until a token is free`);
      }
      const r = await fallback.raw(messages, { ...opts, model: undefined, reasoningEffort: undefined });
      this.totalPrompt += r.promptTokens;
      this.totalCompletion += r.completionTokens;
      return r;
    }
  }

  /**
   * One call on the token pool: the first token not set aside. A token at its
   * limit, or one the subscription rejects, is set aside and the call moves to
   * the next - without spending one of the call's own tries. When none is left,
   * the limit error stands.
   */
  private async onPool(call: (token?: string) => Promise<ClaudeCodeResult>): Promise<ClaudeCodeResult> {
    const pool = this.pool;
    if (!pool) return call();
    const tried = new Set<string>();
    for (;;) {
      const t = pool.pick(tried);
      if (!t) {
        const next = pool.nextFree();
        throw new ClaudeLimitError(`Claude subscription limit: all ${pool.tokens.length} tokens are at their limit`
          + (next ? `; the first is due back around ${new Date(next).toISOString().slice(11, 16)} UTC` : ''));
      }
      tried.add(t.id);
      try {
        return await call(t.token);
      } catch (err) {
        if (err instanceof ClaudeLimitError) pool.setAside(t.id, 'limit', err.message);
        else if (err instanceof ClaudeAuthError) pool.setAside(t.id, 'auth');
        else throw err;
        console.error(`  claude token ${t.id} set aside (${err.message.slice(0, 80)}); trying the next`);
      }
    }
  }

  /**
   * One call through the Claude Code CLI on a subscription (see claude-code.ts).
   * A subscription limit ends the call at once - waiting minutes for a 5-hour
   * window to reset would hold the review open for nothing. Anything else gets
   * two more tries, as an HTTP failure does.
   */
  private async viaClaudeCode(messages: ChatMessage[], opts: CallOptions): Promise<CallResult<string>> {
    const { system, prompt } = splitMessages(messages);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await this.onPool((token) => claudeCodeCall({
          model: opts.model ?? this.cfg.model.name,
          system,
          prompt,
          schema: opts.schema,
          effort: opts.reasoningEffort ?? this.cfg.model.reasoningEffort,
          timeoutMs: this.cfg.model.requestTimeoutMs,
          command: envAny('CLAUDE_COMMAND'),
          token,
        }));
        this.totalPrompt += r.promptTokens;
        this.totalCompletion += r.completionTokens;
        return { value: r.value, reasoning: '', finishReason: r.stopReason ?? 'stop',
          promptTokens: r.promptTokens, completionTokens: r.completionTokens };
      } catch (err) {
        // A limit, a rejected login or a missing CLI will not change in ten seconds.
        if (err instanceof ClaudeLimitError || err instanceof ClaudeAuthError
          || (err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
        lastErr = err;
        if (attempt < 2) await sleep(5_000 * 3 ** attempt);
      }
    }
    throw new Error(`model unreachable after retries: ${String(lastErr)}`);
  }

  get usage() {
    return { promptTokens: this.totalPrompt, completionTokens: this.totalCompletion };
  }

  /** Free-text completion. */
  async text(messages: ChatMessage[], opts: CallOptions = {}): Promise<CallResult<string>> {
    const r = await this.raw(messages, opts);
    return { ...r, value: r.value };
  }

  /**
   * Schema-constrained completion. llama.cpp enforces the grammar, so the only
   * realistic failure is an empty body when the thinking budget swallowed the
   * whole generation — which is why maxTokens is generous and we retry once.
   */
  /** One warning per process, not one per request. */
  private static warnedAboutProvider = false;
  /**
   * Models no provider would route with `temperature`; later calls leave it out.
   * Per client, not per process: the daemon runs reviews with different routing
   * side by side, and one route refusing a temperature says nothing of another.
   */
  private readonly refusesTemperature = new Set<string>();

  async json<T>(messages: ChatMessage[], schema: object, opts: CallOptions = {}): Promise<CallResult<T>> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.raw(messages, {
        ...opts,
        schema,
        // A thinking model spends tokens before it emits a byte of JSON.
        maxTokens: (opts.maxTokens ?? this.cfg.model.maxTokens) * (attempt + 1),
      });
      const body = r.value.trim();
      if (!body) {
        // Empty content with reasoning present is not an exhausted budget - it
        // is a model that put its answer somewhere else. Thinking models
        // routinely write the JSON inside the reasoning and emit nothing after
        // it, and three escalating budgets all "running out" is the tell.
        // Salvage from reasoning only when the object looks like the answer.
        // Reasoning is prose and prose contains objects — an example, a sketch,
        // a fragment of the input quoted back. Handing one of those on as the
        // result is worse than failing: a findings reply without a `findings`
        // key reads downstream as a file reviewed cleanly, which is a false
        // all-clear. The schema already says which keys the answer must have.
        const salvagedFromThinking = r.reasoning ? salvageJson(r.reasoning) : null;
        if (salvagedFromThinking && matchesSchema(salvagedFromThinking, schema)) {
          return { ...r, value: salvagedFromThinking as T };
        }

        // Say what actually happened, so the next failure is a fact rather than
        // another guess: whether the model stopped or was cut off, how much it
        // wrote, and whether any of it was reasoning.
        lastErr = new Error(
          'model returned no content'
          + ` (finish_reason=${r.finishReason || 'unknown'},`
          + ` completion_tokens=${r.completionTokens},`
          + ` reasoning=${r.reasoning ? `${r.reasoning.length} chars` : 'none'},`
          + ` budget=${(opts.maxTokens ?? this.cfg.model.maxTokens) * (attempt + 1)})`,
        );
        continue;
      }
      try {
        return { ...r, value: JSON.parse(body) as T };
      } catch (err) {
        lastErr = err;
        // Grammar-constrained output can still be truncated: salvage the object.
        const salvaged = salvageJson(body);
        if (salvaged) return { ...r, value: salvaged as T };
      }
    }
    throw new Error(`model did not return usable JSON: ${String(lastErr).slice(0, 300)}`);
  }

  private async raw(messages: ChatMessage[], opts: CallOptions): Promise<CallResult<string>> {
    if (this.cfg.model.backend === 'claude-code') return this.viaClaudeOrFallback(messages, opts);
    const model = opts.model ?? this.cfg.model.name;
    const body: Record<string, unknown> = {
      model,
      messages,
      max_tokens: opts.maxTokens ?? this.cfg.model.maxTokens,
    };
    if (!this.refusesTemperature.has(model)) {
      body.temperature = opts.temperature ?? this.cfg.model.temperature;
    }
    // Ollama turns thinking on for any model that can do it unless told
    // otherwise, and its native `think` flag is ignored on this endpoint —
    // `reasoning_effort` is the only lever. Left unset the request is unchanged,
    // so an endpoint that does not know the field never sees it.
    const effort = opts.reasoningEffort ?? this.cfg.model.reasoningEffort;
    if (effort) body.reasoning_effort = effort;

    if (opts.schema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: opts.schemaName ?? 'result', strict: true, schema: opts.schema },
      };
    }
    // Routing is the operator's to decide, not ours. Whatever is configured is
    // passed through untouched; `REVIEWPASS_ZDR=1` stays as a shorthand for the
    // common case of "zero-retention providers only", so CI can set it without
    // a config file. Unset, nothing is sent and a plain OpenAI-compatible
    // server sees a request it understands.
    //
    // Worth configuring deliberately on a broker: reviewing ships proprietary
    // source to whoever serves the request, and a broker left to route on price
    // can land on a provider serving the same model an order of magnitude
    // slower than the fast end of its pool.
    // `REVIEWPASS_ZDR=1` means zero-retention or nothing: if no such provider is
    // serving the model, the request fails rather than quietly going somewhere
    // that keeps the source. `REVIEWPASS_ZDR=prefer` asks for the same routing
    // but lets a review finish when the zero-retention pool is down, announcing
    // on every fallback where the code actually went. The difference matters
    // because the strict promise is the one an operator may have made to
    // someone else - it is not ours to downgrade on their behalf.
    const zdrMode = (envAny('ZDR') ?? '').toLowerCase();
    const zdrPreferred = zdrMode === 'prefer';
    const provider = this.cfg.model.provider
      ?? (zdrMode === '1' || zdrMode === 'true' || zdrMode === 'strict' || zdrPreferred
        ? { zdr: true }
        : undefined);
    // `provider` is OpenRouter's routing field and nothing else understands it.
    // Sent to Ollama, an OpenAI-compatible gateway or a llama.cpp server it is
    // at best ignored and at worst a 400, and the zero-retention promise it is
    // asked to carry would be silently untrue - which is the worst of the three
    // outcomes. Say so once, and send a request the endpoint can actually serve.
    const endpointBase = this.cfg.model.endpoint;
    const routesThroughOpenRouter = /openrouter\.ai/i.test(endpointBase);
    if (routesThroughOpenRouter) {
      const routed = openRouterProvider(provider, Boolean(opts.schema));
      if (Object.keys(routed).length) body.provider = routed;
    } else if (provider && Object.keys(provider).length && !ModelClient.warnedAboutProvider) {
      ModelClient.warnedAboutProvider = true;
      console.error(
        `  provider routing (REVIEWPASS_ZDR) is an OpenRouter feature and ${endpointBase} is not OpenRouter — `
        + 'ignoring it. Whatever retention policy that endpoint has applies instead.',
      );
    }
    let droppedZdr = false;
    let loosenedFormat = false;
    let droppedTemperature = false;
    let rateLimited = 0;

    let lastErr: unknown;
    // Waiting out a rate limit is not the same as failing, so a 429 buys another
    // attempt rather than spending one. Bounded, or a saturated endpoint would
    // hold a review open indefinitely.
    const MAX_ATTEMPTS = 4;
    const MAX_RATE_LIMIT_WAITS = 4;
    for (let attempt = 0; attempt < MAX_ATTEMPTS + Math.min(rateLimited, MAX_RATE_LIMIT_WAITS); attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.cfg.model.requestTimeoutMs);
      // A retry moves to the next replica: if one is wedged, the other answers.
      const endpoint = this.pickEndpoint();
      try {
        const res = await undiciFetch(`${endpoint}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.key() ? { Authorization: `Bearer ${this.key()}` } : {}),
          },
          body: JSON.stringify(body),
          signal: ctl.signal,
          dispatcher: this.transport,
        });
        if (!res.ok) {
          const text = await res.text();
          // A model swap on a 2-slot router shows up as a 503 for a few seconds.
          if (res.status === 503 || res.status >= 500) throw new Error(`upstream ${res.status}: ${text.slice(0, 200)}`);
          // 429 is the one status that asks to be retried: it says the request
          // was fine and arrived too soon. Treating it as fatal meant a review
          // that briefly outran its rate limit lost the file for good — one run
          // hit it 34 times, and because verification fails open, most of those
          // findings reached the author marked unverified rather than checked.
          //
          // `Retry-After` is honoured when the server sends it, in seconds or as
          // a date, because a server that says how long to wait knows better
          // than a doubling guess.
          if (res.status === 429) {
            rateLimited++;
            lastErr = new Error(`model 429: ${text.slice(0, 160)}`);
            // Only wait if the wait buys an attempt. On the last one the loop is
            // about to end, and sleeping up to a minute first delays a failure
            // that is already decided.
            const willRetry = attempt + 1 < MAX_ATTEMPTS + Math.min(rateLimited, MAX_RATE_LIMIT_WAITS);
            if (!willRetry) break;
            await sleep(retryAfterMs(res.headers.get('retry-after'))
              ?? Math.min(60_000, 4_000 * 2 ** attempt));
            continue;
          }
          // OpenRouter with `require_parameters` routes only to providers that
          // accept every parameter sent, and reasoning models such as
          // openai/gpt-5.6-luna take no `temperature`. The default verifier is
          // one of them, so every verification on OpenRouter came back 404
          // "No endpoints found that can handle the requested parameters" and
          // each finding reached the author marked unverified. Those models
          // ignore temperature anyway, so drop it and keep the schema. The model
          // is remembered only once the request succeeds without it, so a 404
          // that was about something else does not cost later calls their
          // temperature.
          if (res.status === 404 && 'temperature' in body
            && /no endpoints found that can handle the requested parameters/i.test(text)) {
            delete body.temperature;
            droppedTemperature = true;
            continue;
          }
          // Not every OpenAI-compatible server implements the strict
          // `json_schema` form; several accept only `json_object`, and one that
          // does not rejects every request the reviewer makes. Ask once for the
          // looser form rather than failing a whole review over the shape of
          // the constraint — `salvageJson` already copes with a reply no
          // grammar policed.
          if (!loosenedFormat && body.response_format
            && /response_format|json_schema|schema/i.test(text)) {
            loosenedFormat = true;
            body.response_format = { type: 'json_object' };
            if (opts.schema) body.messages = withSchema(messages, opts.schema);
            console.error(
              `  ${endpoint} rejected a strict json_schema response format; retrying with json_object `
              + 'and the schema in the prompt. The reply is checked and salvaged rather than grammar-constrained.',
            );
            continue;
          }
          throw Object.assign(new Error(`model ${res.status}: ${text.slice(0, 300)}`), { fatal: true });
        }
        const json = (await res.json()) as ChatResponse;
        // OpenRouter answers 200 with an `error` body when no provider can serve
        // the request - a ZDR filter that matches nothing, or a model that is
        // temporarily unrouteable. Indexing `choices` first turns that into an
        // unreadable TypeError and makes the guard below dead code.
        const choice = json.choices?.[0];
        if (!choice) throw new Error(`model returned no choices: ${JSON.stringify(json).slice(0, 240)}`);
        if (droppedTemperature && !this.refusesTemperature.has(model)) {
          this.refusesTemperature.add(model);
          console.error(`  no provider serves ${model} with a temperature; sending it without one`);
        }
        this.totalPrompt += json.usage?.prompt_tokens ?? 0;
        this.totalCompletion += json.usage?.completion_tokens ?? 0;
        return {
          value: choice.message.content ?? '',
          finishReason: choice.finish_reason ?? '',
          // `||`, not `??`. A server that sends `reasoning_content: ''` next to a
          // populated `thinking` is not null, so nullish coalescing would stop
          // at the empty string and lose the answer this exists to find.
          reasoning: choice.message.reasoning_content || choice.message.thinking || choice.message.reasoning || '',
          promptTokens: json.usage?.prompt_tokens ?? 0,
          completionTokens: json.usage?.completion_tokens ?? 0,
        };
      } catch (err) {
        lastErr = err;
        // OpenRouter reports an empty zero-retention pool as "no healthy
        // upstream" rather than as a routing error, so match on that: it is the
        // one failure a wider pool actually fixes. Done once per request, and
        // only when the operator chose `prefer`.
        if (zdrPreferred && !droppedZdr && /no healthy upstream|no (allowed|available) providers/i.test(String(err))) {
          droppedZdr = true;
          // Only the retention filter goes; `require_parameters` still keeps
          // the request off providers that would ignore the schema.
          const { zdr: _zdr, ...rest } = body.provider as Record<string, unknown>;
          if (Object.keys(rest).length) body.provider = rest;
          else delete body.provider;
          console.error(`  no zero-retention provider is serving ${body.model}; falling back to the open pool for this request`);
          continue;
        }
        if ((err as { fatal?: boolean }).fatal) throw err;
        await sleep(Math.min(30_000, 2_000 * 2 ** attempt));
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(
      `model unreachable after retries${rateLimited ? ` (rate limited ${rateLimited}x)` : ''}: `
      + String(lastErr).slice(0, 300),
    );
  }
}

/**
 * The `provider` field for an OpenRouter request.
 *
 * OpenRouter routes on price by default and does not check that the provider it
 * picks supports the request's parameters: a strict `json_schema` sent to one
 * that lacks structured outputs is dropped, and the model answers in whatever
 * shape it likes. On #5891 that sent DeepSeek V4 Pro to its cheapest provider
 * (no structured outputs) and 26 of 27 files came back unparseable. So a schema
 * request requires the parameters to be supported; an operator who configured
 * `require_parameters` either way keeps their choice.
 */
export function openRouterProvider(
  configured: Record<string, unknown> | undefined,
  schema: boolean,
): Record<string, unknown> {
  return schema ? { require_parameters: true, ...configured } : { ...configured };
}

/** Recover the largest balanced JSON object from a truncated response. */
/**
 * Whether a salvaged object carries the keys the schema demands.
 *
 * Deliberately shallow: this is a shape check to tell an answer from a
 * fragment, not validation. Every required top-level property has to be
 * present, which is enough to reject the sketch a model left in its reasoning
 * and cheap enough to run on every recovery.
 */
export function matchesSchema(value: unknown, schema: object | undefined): boolean {
  if (!value || typeof value !== 'object') return false;
  const required = (schema as { required?: unknown })?.required;
  if (!Array.isArray(required) || !required.length) return true;
  return required.every((k) => typeof k === 'string' && k in (value as Record<string, unknown>));
}

/**
 * How long a server asked us to wait, in milliseconds.
 *
 * `Retry-After` is either a count of seconds or an HTTP date; both are in the
 * wild. A server that says how long knows better than a doubling guess, so its
 * answer wins — bounded, because a header asking for an hour is not an answer
 * a review can use.
 */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(60_000, seconds * 1000);
  const at = Date.parse(header);
  if (!Number.isNaN(at)) return Math.min(60_000, Math.max(0, at - Date.now()));
  return undefined;
}

export function salvageJson(s: string): unknown {
  // One string-aware pass, and only a block that opens and closes at the top
  // level is a candidate. The nesting rule is the important half: a reply cut
  // off mid-write leaves a complete object *inside* an incomplete one, and
  // returning that inner fragment is worse than returning nothing — a half
  // summary reaching the renderer is what took down a finished review.
  //
  // Among top-level candidates the last that parses wins. A block that fails to
  // parse is not the end of the search, because reasoning is prose and prose has
  // braces in it; and a thinking model drafts an object before writing the real
  // one, so the first is often something it discarded.
  let found: unknown = null;
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        try { found = JSON.parse(s.slice(start, i + 1)); } catch { /* the next one may parse */ }
        start = -1;
      }
    }
  }
  return found;
}
