import Anthropic from '@anthropic-ai/sdk';
import type { z } from 'zod';
import { getImportParserEnv } from '@/lib/env';

let cached: Anthropic | null = null;

function getClient(): Anthropic {
  if (cached) return cached;
  cached = new Anthropic({ apiKey: getImportParserEnv().ANTHROPIC_API_KEY });
  return cached;
}

export class LlmError extends Error {
  constructor(
    message: string,
    public code:
      | 'invalid_json'
      | 'schema_invalid'
      | 'api_failure'
      | 'empty'
      | 'truncated'
      | 'refused',
    public override cause?: unknown,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export type LlmRunResult<T> = {
  data: T;
  model: string;
  tokensUsed: { input: number; output: number };
};

type RunInput<T> = {
  modelId: string;
  systemPrompt: string;
  userPrompt: string;
  file: { kind: 'pdf'; base64: string } | { kind: 'text'; text: string } | null;
  outputSchema: z.ZodSchema<T>;
  maxTokens?: number;
};

function extractJson(text: string): unknown {
  // Look for the first { and the matching closing }. LLM can occasionally
  // wrap JSON in prose; we strip that defensively.
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new LlmError('no JSON found in LLM output', 'invalid_json');
  }
  const slice = text.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch (err) {
    throw new LlmError('JSON.parse failed on LLM output', 'invalid_json', err);
  }
}

/**
 * Timeout explícito de cada llamada al LLM, por DEBAJO de la maxDuration de la
 * función de parseo (300s) y dejando margen para el post-procesado (dedup +
 * inserts). Si la generación se pasa de esto, el SDK aborta y el caller marca el
 * import como 'error' — en vez de que Vercel mate la función a mitad de la llamada
 * y el import quede colgado en 'parsing' (ahí el catch no llega a correr).
 * `maxRetries: 0`: que el SDK NO reintente el timeout (duplicaría la duración y
 * reventaría el presupuesto de la función). El retry de JSON/schema lo maneja
 * `runParser` aparte.
 */
const PARSE_LLM_TIMEOUT_MS = 220_000;

/**
 * Techo de tokens de SALIDA por llamada (modelos previos a Sonnet 5.5).
 *
 * Por qué 64k y no 16k: con 16k, cuatro extractos largos (los ICBC de la caja
 * 0926 y las cajas de ahorro de Pau) cortaban el JSON a la mitad y el import
 * moría con `invalid_json` — un truncamiento silencioso disfrazado de error de
 * parseo. `claude-sonnet-4-6` admite hasta 128k de salida y `claude-haiku-4-5`
 * hasta 64k; 64k sirve para los dos.
 *
 * Esto NO encarece los parseos normales: se paga por token generado, no por el
 * límite. Sólo levanta el techo para los que hoy no entran.
 *
 * Va de la mano con el streaming (ver abajo): por encima de ~16k, la llamada
 * no-streaming del SDK corta por timeout HTTP antes de terminar de generar.
 */
const PARSE_MAX_OUTPUT_TOKENS = 64_000;

/**
 * Techo de salida para Sonnet 5.5 (admite hasta 128k). Más alto que el de 4.6
 * por dos motivos: (1) el thinking adaptativo descuenta de `max_tokens` aunque
 * no se devuelva su texto, y (2) el tokenizer de la línea 5.x cuenta ~30% más
 * tokens para el mismo texto, así que el mismo JSON que en 4.6 entraba en 64k
 * acá puede no entrar.
 */
const PARSE_MAX_OUTPUT_TOKENS_SONNET_5_5 = 96_000;

/**
 * Effort para la extracción en Sonnet 5.5. `low` con thinking adaptativo: el
 * modelo piensa sólo cuando el extracto lo amerita (p. ej. un resumen con
 * cuotas o signos raros) y se lo salta en los simples. Es el reemplazo que la
 * guía de migración recomienda para rutas que en 4.6 corrían sin thinking (la
 * nuestra corría así), y la extracción está en la lista de casos para `low`.
 * Subirlo agrega latencia contra el timeout de 220s y consume `max_tokens`.
 * Si en la revisión aparecen errores de razonamiento, el primer paso es subir a
 * `medium`, no agregar instrucciones al prompt.
 */
export const PARSE_EFFORT_SONNET_5_5 = 'low' as const;

/** Beta del fallback server-side ante rechazos (`stop_reason: "refusal"`). */
const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export type ParserModelParams = Pick<
  Anthropic.Beta.Messages.MessageCreateParamsNonStreaming,
  'max_tokens' | 'thinking' | 'output_config' | 'betas' | 'fallbacks'
>;

/**
 * Parámetros del request que dependen del modelo. El modelo sale de env
 * (`IMPORT_PARSER_MODEL_DEFAULT`, o `--model` en el script de reparse), así que
 * el request tiene que ser válido para cualquiera de los que se pueden elegir:
 *
 * - `claude-sonnet-5-5`: thinking adaptativo + effort explícito + fallback
 *   server-side (`fallbacks: "default"` → Claude Sonnet 5 si el rechazo es de
 *   las categorías `cyber`/`frontier_llm`; las demás no se reintentan).
 * - Cualquier otro (`claude-sonnet-4-6`, `claude-haiku-4-5-20251001`): el
 *   request de siempre, sin `thinking` ni `output_config`. En esos modelos
 *   omitir `thinking` = sin thinking, y Haiku 4.5 no acepta `effort` ni
 *   thinking adaptativo, así que mandarlos sería un 400.
 *
 * Ninguno usa `temperature` ni `tool_choice` forzado (en Sonnet 5.5 son 400).
 */
export function parserModelParams(modelId: string): ParserModelParams {
  if (modelId.startsWith('claude-sonnet-5-5')) {
    return {
      max_tokens: PARSE_MAX_OUTPUT_TOKENS_SONNET_5_5,
      thinking: { type: 'adaptive' },
      output_config: { effort: PARSE_EFFORT_SONNET_5_5 },
      betas: [SERVER_SIDE_FALLBACK_BETA],
      fallbacks: 'default',
    };
  }
  return { max_tokens: PARSE_MAX_OUTPUT_TOKENS };
}

/**
 * Llama al modelo con un mensaje compuesto (PDF + texto) o solo texto, valida
 * con Zod, y reintenta UNA vez si el JSON viene roto.
 */
export async function runParser<T>(input: RunInput<T>): Promise<LlmRunResult<T>> {
  const client = getClient();
  const modelParams = parserModelParams(input.modelId);
  const maxTokens = input.maxTokens ?? modelParams.max_tokens;

  async function callOnce(extraInstruction?: string): Promise<LlmRunResult<T>> {
    const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [];
    if (input.file?.kind === 'pdf') {
      content.push({
        type: 'document',
        source: {
          type: 'base64',
          media_type: 'application/pdf',
          data: input.file.base64,
        },
      });
    }
    const textPrompt = extraInstruction
      ? `${input.userPrompt}\n\n${extraInstruction}`
      : input.userPrompt;
    content.push({ type: 'text', text: textPrompt });
    if (input.file?.kind === 'text') {
      content.push({
        type: 'text',
        text: `\n\n--- ARCHIVO (texto crudo) ---\n${input.file.text}`,
      });
    }

    let response: Anthropic.Beta.Messages.BetaMessage;
    try {
      // STREAMING, no `messages.create`: por encima de ~16k tokens de salida la
      // llamada no-streaming del SDK aborta por timeout HTTP antes de que el
      // modelo termine de generar. En streaming la conexión se mantiene viva
      // con cada chunk, que es lo que habilita el techo de 64k de arriba.
      // `finalMessage()` devuelve el Message completo, así que el resto de la
      // función (stop_reason, usage, content) no cambia.
      // Endpoint beta (`client.beta`) porque el fallback server-side es beta;
      // para los modelos sin `betas` es el mismo request de siempre.
      const stream = client.beta.messages.stream(
        {
          ...modelParams,
          model: input.modelId,
          max_tokens: maxTokens,
          system: input.systemPrompt,
          messages: [{ role: 'user', content }],
        },
        { timeout: PARSE_LLM_TIMEOUT_MS, maxRetries: 0 },
      );
      response = await stream.finalMessage();
    } catch (err) {
      // Extraer info útil del error del SDK (sin loggear el body crudo, que
      // podría contener prompt/contenido). Surface status + tipo + modelo.
      const e = err as {
        status?: number;
        message?: string;
        type?: string;
        error?: { type?: string; message?: string };
      };
      const status = e.status ?? 0;
      const innerType = e.error?.type ?? e.type ?? 'unknown';
      const innerMsg = e.error?.message ?? e.message ?? 'no-message';
      const detail = `status=${status} type=${innerType} model=${input.modelId} msg=${innerMsg}`;
      console.error('[llm] anthropic api failure', {
        status,
        type: innerType,
        model: input.modelId,
        // El message del SDK suele incluir "404 model not found" o similar;
        // no expone payload, es seguro loggearlo.
        message: innerMsg.slice(0, 200),
      });
      throw new LlmError(`Anthropic API call failed (${detail})`, 'api_failure', err);
    }

    // Rechazo (Sonnet 5.5 en adelante): HTTP 200 con `stop_reason: "refusal"` y
    // `content` vacío o parcial. Hay que mirarlo ANTES de leer el contenido: un
    // parcial podría parecer JSON válido pero incompleto. No se reintenta (el
    // reintento de abajo es para JSON roto; un rechazo se repetiría igual). Se
    // loggea sólo modelo + categoría, nunca contenido.
    if (response.stop_reason === 'refusal') {
      const category = response.stop_details?.category ?? null;
      console.error('[llm] response refused', { model: response.model, category });
      throw new LlmError(
        `El modelo (${response.model}) se negó a procesar el extracto (categoría: ${category ?? 'sin categoría'}). Reintentá el parseo; si se repite, probá con otro modelo (IMPORT_PARSER_MODEL_DEFAULT).`,
        'refused',
      );
    }

    // Si respondió un modelo de fallback (rechazo del principal + reintento
    // server-side), dejarlo registrado: el `model` del resultado ya lo refleja.
    const fallbackRan = (response.usage.iterations ?? []).some(
      (it) => it.type === 'fallback_message',
    );
    if (fallbackRan) {
      console.warn('[llm] served by fallback model', {
        requested: input.modelId,
        servedBy: response.model,
      });
    }

    // Un truncamiento SIEMPRE rompe el JSON (queda partido a la mitad), así que
    // hasta ahora se veía como `invalid_json`: un error de parseo que mandaba a
    // buscar el problema en el prompt en vez de en el límite de tokens. Cortar
    // acá con un mensaje explícito ahorra ese desvío — fue lo que hizo fallar 4
    // extractos largos en la carga masiva de 2026-08.
    if (response.stop_reason === 'max_tokens') {
      console.error('[llm] response truncated by max_tokens', {
        model: input.modelId,
        maxTokens,
        outputTokens: response.usage.output_tokens,
      });
      throw new LlmError(
        `El extracto es más largo que el límite de salida del parser (${maxTokens} tokens, thinking incluido): la respuesta quedó cortada. Subí el techo de salida en lib/imports/llm.ts o partí el archivo por período.`,
        'truncated',
      );
    }

    const text = response.content
      // Filtrar por tipo, no por posición: con thinking adaptativo la respuesta
      // puede arrancar con bloques `thinking` (vacíos) y, si hubo fallback, un
      // bloque `fallback`. Sólo el texto trae el JSON.
      .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    if (!text.trim()) {
      throw new LlmError('LLM returned empty content', 'empty');
    }

    const json = extractJson(text);
    const parsed = input.outputSchema.safeParse(json);
    if (!parsed.success) {
      // Diagnóstico defensivo: loggea la forma del output (keys del primer
      // elemento, sin valores) para que podamos ajustar prompt o preprocess
      // cuando el modelo se desvía. NUNCA loggea montos.
      try {
        const root = json as Record<string, unknown>;
        const lines = Array.isArray(root?.lines) ? (root.lines as unknown[]) : [];
        const sampleKeys =
          lines[0] && typeof lines[0] === 'object'
            ? Object.keys(lines[0] as Record<string, unknown>)
            : Object.keys(root ?? {});
        console.warn(
          '[llm] schema mismatch — output keys:',
          sampleKeys,
          'lineCount:',
          lines.length,
        );
      } catch {
        /* swallow logging errors */
      }
      throw new LlmError(
        `output failed schema: ${parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('; ')}`,
        'schema_invalid',
        parsed.error,
      );
    }
    return {
      data: parsed.data,
      model: response.model,
      tokensUsed: {
        input: response.usage.input_tokens,
        output: response.usage.output_tokens,
      },
    };
  }

  try {
    return await callOnce();
  } catch (err) {
    if (err instanceof LlmError && (err.code === 'invalid_json' || err.code === 'schema_invalid')) {
      // Reintento con instrucción explícita. Es una conversación NUEVA (no se
      // reenvía la respuesta anterior), así que no hay bloques de thinking que
      // preservar entre turnos.
      return callOnce(
        'IMPORTANTE: tu respuesta anterior no fue JSON válido o no cumplió el schema. Devolvé ÚNICAMENTE un objeto JSON puro, sin texto antes ni después, sin markdown fences, que cumpla el schema indicado.',
      );
    }
    throw err;
  }
}
