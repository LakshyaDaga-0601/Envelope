import type { NarrativeSection, ReportImages, ReportPayload } from '@envelope/report';
import { SECTION_IDS, renderReportHtml, templateNarrative, validateNarrative } from '@envelope/report';
import { launchBrowser } from './browser';
import { env } from './env';

/**
 * Time budget for the narrative (ms). The Vercel function allows 120 s (scripts/build-vercel.mjs);
 * PDF rendering and a Chromium cold start need about 20 s of that.
 */
const NARRATIVE_BUDGET_MS = 80_000;
const PROVIDER_CAP_MS = { gemini: 45_000, groq: 25_000 };
/** A validator retry is attempted only with at least this much budget left. */
const RETRY_MIN_MS = 30_000;

const SYSTEM_PROMPT = `You are a senior Indian environmental consultant writing a construction-phase environmental assessment for submission to a regulator.
Write formal, concise prose in the third person. Use ONLY numbers that appear in the JSON payload, exactly as written there, with their units. Do not compute new numbers, totals, differences or percentages.
Refer to tables by number: payload.tables[0] is Table 1, payload.tables[1] is Table 2, and so on. Read each table's note; it defines the period and assumptions behind its figures.
Say "indicative" for any comparison with limits. Never say "compliant" or "guaranteed". No marketing language. Do not mention AI or language models.
Return JSON {"sections":[{"id","title","paragraphs":[...]}]} with these sections in order: ${SECTION_IDS.map((s) => `${s.id} (${s.title})`).join(', ')}. Two or three short paragraphs per section.`;

const SECTIONS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    sections: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING', enum: SECTION_IDS.map((s) => s.id) },
          title: { type: 'STRING' },
          paragraphs: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['id', 'title', 'paragraphs'],
      },
    },
  },
  required: ['sections'],
};

function parseSections(text: string): NarrativeSection[] {
  const json = JSON.parse(text.replace(/^```json\s*|```$/g, '')) as { sections?: NarrativeSection[] };
  const secs = (json.sections ?? []).filter(
    (s) => s && typeof s.id === 'string' && Array.isArray(s.paragraphs),
  );
  if (secs.length < 5) throw new Error('too few sections');
  return secs.map((s) => ({ id: s.id, title: s.title ?? s.id, paragraphs: s.paragraphs.map(String) }));
}

async function geminiCall(model: string, userText: string, signal: AbortSignal): Promise<NarrativeSection[]> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.geminiApiKey ?? '' },
    signal,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig: {
        temperature: 0.25,
        responseMimeType: 'application/json',
        responseSchema: SECTIONS_SCHEMA,
        // Gemini 3 thinks at length by default: a report took 154 s, with low thinking 27 s
        // (measured 2026-10-26, gemini-3.5-flash, 19 KB payload). The prose needs no deep reasoning.
        ...(/^gemini-3/.test(model) ? { thinkingConfig: { thinkingLevel: 'low' } } : {}),
      },
    }),
  });
  if (!res.ok) throw new Error(`gemini ${model} ${res.status}`);
  const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  return parseSections(body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '');
}

/** Model from env first, then a stable fallback model. */
async function gemini(userText: string, signal: AbortSignal): Promise<NarrativeSection[]> {
  // Models available to the key on 2026-10-07; 2.5 Flash is closed to new keys (404).
  const models = [
    ...new Set([
      env.geminiModel ?? 'gemini-3.5-flash',
      'gemini-3.5-flash',
      'gemini-3-flash-preview',
      'gemini-flash-latest',
    ]),
  ];
  let last: unknown = new Error('no model');
  for (const m of models) {
    try {
      return await geminiCall(m, userText, signal);
    } catch (err) {
      last = err;
      console.warn('[report]', (err as Error).message);
      if (signal.aborted) break;
    }
  }
  throw last;
}

async function groq(userText: string, signal: AbortSignal): Promise<NarrativeSection[]> {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.groqApiKey ?? ''}` },
    body: JSON.stringify({
      model: env.groqModel ?? 'openai/gpt-oss-120b',
      temperature: 0.25,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userText },
      ],
    }),
  });
  if (!res.ok) throw new Error(`groq ${res.status}`);
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return parseSections(body.choices?.[0]?.message?.content ?? '');
}

/**
 * Gemini → Groq within the deadline; null when no LLM is reachable (CLAUDE.md §3). Each call gets
 * an AbortSignal, so a timed-out request is cancelled rather than left running.
 */
async function llm(
  userText: string,
  deadline: number,
): Promise<{ sections: NarrativeSection[]; source: string } | null> {
  const providers = [
    { name: 'Gemini', key: env.geminiApiKey, cap: PROVIDER_CAP_MS.gemini, call: gemini },
    { name: 'Groq', key: env.groqApiKey, cap: PROVIDER_CAP_MS.groq, call: groq },
  ];
  for (const p of providers) {
    const left = deadline - Date.now();
    if (!p.key || left < 5_000) continue;
    try {
      const signal = AbortSignal.timeout(Math.min(p.cap, left));
      return { sections: await p.call(userText, signal), source: p.name };
    } catch (err) {
      console.warn(`[report] ${p.name} failed:`, (err as Error).message);
    }
  }
  return null;
}

/**
 * LLM narrative checked by the number validator (HANDOVER Appendix B): on failure, one retry
 * with the error list; anything still failing is dropped and logged. No LLM → template writer.
 */
async function narrative(payload: ReportPayload) {
  const deadline = Date.now() + NARRATIVE_BUDGET_MS;
  const first = await llm(JSON.stringify(payload), deadline);
  if (!first) {
    return {
      ...validateNarrative(templateNarrative(payload), payload),
      source: 'Deterministic template',
      retried: false,
    };
  }
  let checked = validateNarrative(first.sections, payload);
  let retried = false;
  if (checked.dropped.length && deadline - Date.now() >= RETRY_MIN_MS) {
    retried = true;
    const errors = checked.dropped.map((d) => `- "${d.sentence}" (${d.reason})`).join('\n');
    const prompt = [
      JSON.stringify(payload),
      'Your previous draft contained sentences with numbers or wording that are not allowed:',
      errors,
      'Rewrite all sections using only numbers that appear in the payload, exactly as written.',
    ].join('\n\n');
    const second = await llm(prompt, deadline);
    if (second) {
      const again = validateNarrative(second.sections, payload);
      if (again.dropped.length <= checked.dropped.length) checked = again;
    }
  }
  for (const d of checked.dropped) console.warn(`[report] dropped sentence (${d.reason}): ${d.sentence}`);
  return { ...checked, source: `${first.source}, figures validated`, retried };
}

export async function buildReport(payload: ReportPayload, images: ReportImages) {
  const checked = await narrative(payload);
  // Any section the LLM omitted, or that validation emptied, comes from the template writer.
  const fallback = templateNarrative(payload);
  const merged = SECTION_IDS.map(({ id, title }) => {
    const s = checked.sections.find((x) => x.id === id);
    return s && s.paragraphs.length ? { ...s, title } : fallback.find((x) => x.id === id)!;
  });
  const html = renderReportHtml(payload, merged, images, checked.source);
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const name = payload.project.name.replace(/[<>&]/g, '');
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: `<div style="font-size:7pt;color:#888;width:100%;padding:0 16mm;font-family:Segoe UI,Arial">${name} · v${payload.meta.version}</div>`,
      footerTemplate:
        '<div style="font-size:7pt;color:#888;width:100%;padding:0 16mm;text-align:right;font-family:Segoe UI,Arial">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
      margin: { top: '18mm', bottom: '20mm', left: '16mm', right: '16mm' },
    });
    // Returned in the response, not stored: serverless instances share no disk between requests.
    return {
      pdf,
      narrativeSource: checked.source,
      dropped: checked.dropped.length,
      retried: checked.retried,
    };
  } finally {
    await browser.close();
  }
}
