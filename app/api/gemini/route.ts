import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_GEMINI_MODEL, getGeminiClient } from '@/lib/gemini';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface IncomingMessage {
  role?: string;
  content?: string;
  text?: string;
}

interface GeminiContentPart {
  text: string;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiContentPart[];
}

function formatContents(messages: IncomingMessage[] = []): GeminiContent[] {
  const normalized: GeminiContent[] = [];

  for (const m of messages) {
    const text = typeof m?.content === 'string'
      ? m.content
      : (typeof m?.text === 'string' ? m.text : '');
    if (!text) continue;

    const role: 'user' | 'model' =
      m?.role === 'model' || m?.role === 'assistant' ? 'model' : 'user';

    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push({ text });
    } else {
      normalized.push({ role, parts: [{ text }] });
    }
  }

  if (normalized.length === 0) {
    normalized.push({ role: 'user', parts: [{ text: 'Hello' }] });
  }

  return normalized;
}

function unwrapErrorMessage(raw: string): string {
  let current = raw.trim();
  for (let depth = 0; depth < 3; depth++) {
    if (!current.startsWith('{')) break;
    try {
      const parsed = JSON.parse(current) as { error?: { message?: string } | string; message?: string };
      const next =
        (typeof parsed?.error === 'object' ? parsed.error?.message : parsed?.error) ||
        parsed?.message;
      if (typeof next === 'string' && next.trim()) {
        current = next.trim();
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return current;
}

function extractErrorDetails(err: unknown): { status: number; message: string } {
  const errObj = err as { status?: number; statusCode?: number; message?: string } | null;
  const rawStatus = errObj?.status ?? errObj?.statusCode;
  const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600
    ? rawStatus
    : 500;
  const rawMessage = errObj?.message || 'Gemini API request failed.';
  return { status, message: unwrapErrorMessage(rawMessage) };
}

export async function POST(req: NextRequest): Promise<Response> {
  let body: {
    system?: string;
    messages?: IncomingMessage[];
    stream?: boolean;
  };

  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  let ai;
  try {
    ai = getGeminiClient();
  } catch (err) {
    const { message } = extractErrorDetails(err);
    return NextResponse.json({ error: message }, { status: 503 });
  }

  const contents = formatContents(Array.isArray(body?.messages) ? body.messages : []);
  const systemInstruction = typeof body?.system === 'string' && body.system.trim()
    ? body.system.trim()
    : undefined;

  // Hardcoded free-tier model: gemini-4-hydrogen.
  // Per @google/genai guidance, omit deprecated sampling params (temperature, topP, topK, candidateCount).
  const requestParams = {
    model: DEFAULT_GEMINI_MODEL,
    contents,
    ...(systemInstruction ? { config: { systemInstruction } } : {}),
  };

  if (body?.stream === false) {
    try {
      const response = await ai.models.generateContent(requestParams);
      const finishReason = response.candidates?.[0]?.finishReason;
      if (
        typeof finishReason === 'string' &&
        finishReason !== 'STOP' &&
        finishReason !== 'FINISH_REASON_UNSPECIFIED'
      ) {
        return NextResponse.json(
          { error: `Gemini stream terminated: ${finishReason}` },
          { status: 502 }
        );
      }
      return NextResponse.json({
        model: DEFAULT_GEMINI_MODEL,
        text: response.text ?? '',
      });
    } catch (err) {
      const { status, message } = extractErrorDetails(err);
      return NextResponse.json({ error: message }, { status });
    }
  }

  let responseStream: AsyncIterable<{
    text?: string;
    candidates?: Array<{ finishReason?: string }>;
  }>;

  try {
    responseStream = await ai.models.generateContentStream(requestParams);
  } catch (err) {
    const { status, message } = extractErrorDetails(err);
    return NextResponse.json({ error: message }, { status });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (payload: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };

      try {
        for await (const chunk of responseStream) {
          if (req.signal.aborted) {
            break;
          }

          const finishReason = chunk.candidates?.[0]?.finishReason;
          if (
            typeof finishReason === 'string' &&
            finishReason !== 'STOP' &&
            finishReason !== 'FINISH_REASON_UNSPECIFIED'
          ) {
            sendEvent({ error: `Gemini stream terminated: ${finishReason}` });
            break;
          }

          if (chunk.text) {
            sendEvent({ text: chunk.text });
          }
        }

        if (!req.signal.aborted) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        }
      } catch (err) {
        if (!req.signal.aborted) {
          const { message } = extractErrorDetails(err);
          sendEvent({ error: message });
        }
      } finally {
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
