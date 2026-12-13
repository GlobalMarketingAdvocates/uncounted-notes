// Uncounted — ai-ask edge function.
//
// POST { question: string, excerpts: [{ title, text }] }
//   -> { answer: string, model: string }
// Auth: Supabase user JWT in Authorization header (verified via getUser).
// The client retrieves matching note excerpts locally/from its own rows and
// sends only those; this function never reads the notes table itself.
// Secret: OPENAI_API_KEY (edge-function secret only, never in static code).
// Optional: OPENAI_MODEL (defaults below). Unconfigured -> clean 503.

import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const MAX_QUESTION_CHARS = 2000;
const MAX_EXCERPTS = 12;
const MAX_EXCERPT_CHARS = 4000;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const openAiKey = Deno.env.get("OPENAI_API_KEY");
  if (!openAiKey) return json({ error: "AI not configured" }, 503);

  // Verify the caller's Supabase JWT.
  const authHeader = req.headers.get("Authorization") ?? "";
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError || !userData.user) return json({ error: "Unauthorized" }, 401);

  let payload: { question?: unknown; excerpts?: unknown };
  try {
    payload = await req.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const question = typeof payload.question === "string"
    ? payload.question.trim()
    : "";
  if (!question || question.length > MAX_QUESTION_CHARS) {
    return json({ error: "question is required (max 2000 chars)" }, 400);
  }

  const rawExcerpts = Array.isArray(payload.excerpts) ? payload.excerpts : [];
  const excerpts = rawExcerpts.slice(0, MAX_EXCERPTS).map((e) => {
    const item = (e ?? {}) as { title?: unknown; text?: unknown };
    return {
      title: String(item.title ?? "Untitled").slice(0, 200),
      text: String(item.text ?? "").slice(0, MAX_EXCERPT_CHARS),
    };
  }).filter((e) => e.text.length > 0);

  if (excerpts.length === 0) {
    return json({
      answer:
        "I couldn't find anything in your notes that matches that yet. " +
        "Try different words, or import more notes first.",
      model: null,
    });
  }

  const model = Deno.env.get("OPENAI_MODEL") ?? "gpt-4o-mini";
  const context = excerpts
    .map((e, i) => `[${i + 1}] ${e.title}\n${e.text}`)
    .join("\n\n---\n\n");

  let openAiRes: Response;
  try {
    openAiRes = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openAiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content:
              "You answer questions using ONLY the user's note excerpts " +
              "provided. Cite notes by their bracketed number, e.g. [2]. " +
              "If the excerpts don't contain the answer, say so plainly " +
              "instead of guessing.",
          },
          {
            role: "user",
            content: `Note excerpts:\n\n${context}\n\nQuestion: ${question}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return json({ error: "AI provider unreachable" }, 502);
  }

  if (!openAiRes.ok) {
    // Don't leak provider error bodies (may echo request details).
    return json({ error: `AI provider error (${openAiRes.status})` }, 502);
  }

  const completion = await openAiRes.json();
  const answer = completion?.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) {
    return json({ error: "AI returned an empty answer" }, 502);
  }

  return json({ answer: answer.trim(), model });
});
