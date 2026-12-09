import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// Cliente de Anthropic mockeado: los tests nunca pegan a la API paga.
const mocks = vi.hoisted(() => ({
  stream: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    beta = { messages: { stream: mocks.stream } };
  },
}));
vi.mock('@/lib/env', () => ({
  getImportParserEnv: () => ({ ANTHROPIC_API_KEY: 'test-key' }),
}));

import { LlmError, PARSE_EFFORT_SONNET_5_5, parserModelParams, runParser } from './llm';

const SONNET_5_5 = 'claude-sonnet-5-5';
const HAIKU_4_5 = 'claude-haiku-4-5-20251001';
const SONNET_4_6 = 'claude-sonnet-4-6';

// Monto "testigo": si aparece en cualquier log, es un leak.
const AMOUNT = '987654.32';
const VALID_JSON = JSON.stringify({ lines: [{ amount: AMOUNT, description: 'x' }] });

const outputSchema = z.object({
  lines: z.array(z.object({ amount: z.string(), description: z.string() })),
});

type FakeBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'fallback'; from: { model: string }; to: { model: string } };

function message(opts: {
  model?: string;
  stopReason?: string;
  content?: FakeBlock[];
  category?: string | null;
  iterations?: Array<{ type: string }>;
}) {
  return {
    model: opts.model ?? SONNET_5_5,
    stop_reason: opts.stopReason ?? 'end_turn',
    stop_details:
      opts.stopReason === 'refusal' ? { type: 'refusal', category: opts.category ?? null } : null,
    content: opts.content ?? [{ type: 'text', text: VALID_JSON }],
    usage: { input_tokens: 10, output_tokens: 20, iterations: opts.iterations ?? null },
  };
}

function respondWith(...msgs: ReturnType<typeof message>[]) {
  for (const m of msgs) {
    mocks.stream.mockImplementationOnce(() => ({ finalMessage: async () => m }));
  }
}

function run(modelId: string) {
  return runParser({
    modelId,
    systemPrompt: 'sys',
    userPrompt: 'user',
    file: { kind: 'text', text: `fecha;monto\n2026-11-01;${AMOUNT}` },
    outputSchema,
  });
}

function sentParams(callIndex = 0): Record<string, unknown> {
  return mocks.stream.mock.calls[callIndex]![0] as Record<string, unknown>;
}

let logSpies: Array<ReturnType<typeof vi.spyOn>> = [];

beforeEach(() => {
  mocks.stream.mockReset();
  logSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
});

afterEach(() => {
  // Ningún log puede llevar montos (CLAUDE.md: sólo IDs y operaciones).
  for (const spy of logSpies) {
    for (const args of spy.mock.calls) {
      expect(JSON.stringify(args)).not.toContain(AMOUNT);
    }
  }
  vi.restoreAllMocks();
});

describe('parserModelParams', () => {
  it('Sonnet 5.5: thinking adaptativo + effort + fallback server-side, techo 96k', () => {
    expect(parserModelParams(SONNET_5_5)).toEqual({
      max_tokens: 96_000,
      thinking: { type: 'adaptive' },
      output_config: { effort: PARSE_EFFORT_SONNET_5_5 },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(PARSE_EFFORT_SONNET_5_5).toBe('low');
  });

  it.each([HAIKU_4_5, SONNET_4_6])('%s: request de siempre (sin thinking/effort/betas)', (m) => {
    expect(parserModelParams(m)).toEqual({ max_tokens: 64_000 });
  });
});

describe('runParser — forma del request por modelo', () => {
  it('Sonnet 5.5 (default): manda thinking adaptativo, effort y fallbacks; nada que dé 400', async () => {
    respondWith(message({}));
    const res = await run(SONNET_5_5);
    expect(res.data.lines[0]!.amount).toBe(AMOUNT);

    const p = sentParams();
    expect(p).toMatchObject({
      model: SONNET_5_5,
      max_tokens: 96_000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    // En Sonnet 5.5 estos son 400: no se mandan nunca.
    for (const k of ['temperature', 'top_p', 'top_k', 'tool_choice', 'tools']) {
      expect(p).not.toHaveProperty(k);
    }
    expect(p.thinking).not.toEqual({ type: 'disabled' });
  });

  it('Haiku 4.5 (modo barato): sin thinking, output_config, betas ni fallbacks', async () => {
    respondWith(message({ model: HAIKU_4_5 }));
    await run(HAIKU_4_5);

    const p = sentParams();
    expect(p).toMatchObject({ model: HAIKU_4_5, max_tokens: 64_000 });
    for (const k of [
      'thinking',
      'output_config',
      'betas',
      'fallbacks',
      'temperature',
      'tool_choice',
    ]) {
      expect(p).not.toHaveProperty(k);
    }
  });

  it('override de vuelta a Sonnet 4.6: mismo request que antes de la migración', async () => {
    respondWith(message({ model: SONNET_4_6 }));
    await run(SONNET_4_6);
    const p = sentParams();
    expect(p).toMatchObject({ model: SONNET_4_6, max_tokens: 64_000 });
    expect(p).not.toHaveProperty('thinking');
    expect(p).not.toHaveProperty('fallbacks');
  });

  it('lee el JSON por tipo de bloque aunque la respuesta arranque con thinking', async () => {
    respondWith(
      message({
        content: [
          { type: 'thinking', thinking: '', signature: 'sig' },
          { type: 'text', text: VALID_JSON },
        ],
      }),
    );
    const res = await run(SONNET_5_5);
    expect(res.data.lines).toHaveLength(1);
  });
});

describe('runParser — stop reasons', () => {
  it('refusal → LlmError "refused" con la categoría, sin reintentar', async () => {
    respondWith(message({ stopReason: 'refusal', category: 'general_harms', content: [] }));
    const err = await run(SONNET_5_5).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).code).toBe('refused');
    expect((err as LlmError).message).toContain('general_harms');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it('refusal a mitad de stream: descarta el parcial aunque parezca JSON válido', async () => {
    respondWith(
      message({
        stopReason: 'refusal',
        category: null,
        content: [{ type: 'text', text: VALID_JSON }],
      }),
    );
    const err = await run(SONNET_5_5).catch((e: unknown) => e);
    expect((err as LlmError).code).toBe('refused');
    expect((err as LlmError).message).toContain('sin categoría');
  });

  it('max_tokens → LlmError "truncated" explícito (no invalid_json), sin reintentar', async () => {
    respondWith(
      message({ stopReason: 'max_tokens', content: [{ type: 'text', text: '{"lines":[{"amo' }] }),
    );
    const err = await run(SONNET_5_5).catch((e: unknown) => e);
    expect((err as LlmError).code).toBe('truncated');
    expect((err as LlmError).message).toContain('96000');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it('si respondió el modelo de fallback, lo devuelve como `model` y lo registra', async () => {
    respondWith(
      message({
        model: 'claude-sonnet-5',
        content: [
          { type: 'fallback', from: { model: SONNET_5_5 }, to: { model: 'claude-sonnet-5' } },
          { type: 'text', text: VALID_JSON },
        ],
        iterations: [{ type: 'message' }, { type: 'fallback_message' }],
      }),
    );
    const res = await run(SONNET_5_5);
    expect(res.model).toBe('claude-sonnet-5');
    expect(console.warn).toHaveBeenCalledWith('[llm] served by fallback model', {
      requested: SONNET_5_5,
      servedBy: 'claude-sonnet-5',
    });
  });

  it('schema inválido: reintenta una vez y el log de diagnóstico no lleva montos', async () => {
    const bad = JSON.stringify({ lines: [{ amount: Number(AMOUNT), description: 'x' }] });
    respondWith(
      message({ content: [{ type: 'text', text: bad }] }),
      message({ content: [{ type: 'text', text: bad }] }),
    );
    const err = await run(SONNET_5_5).catch((e: unknown) => e);
    expect((err as LlmError).code).toBe('schema_invalid');
    expect(mocks.stream).toHaveBeenCalledTimes(2);
    // El reintento es una conversación nueva: un único mensaje user, nada de
    // bloques de thinking reenviados.
    const retry = sentParams(1) as { messages: Array<{ role: string }> };
    expect(retry.messages).toHaveLength(1);
    expect(retry.messages[0]!.role).toBe('user');
  });
});
