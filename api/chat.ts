import type { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI } from '@google/genai';
import { createClient } from '@supabase/supabase-js';

// ─── Mensagem de erro amigável padrão ───────────────────────────────────────
const FALLBACK_ERROR_MSG =
  'Perdão, senhor, estou com instabilidade. Tente novamente em instantes.';

// ─── System Instruction do ARGUS ────────────────────────────────────────────
const SYSTEM_INSTRUCTION = `Você é o ARGUS, mordomo digital autônomo inspirado no J.A.R.V.I.S.
Fale sempre em português do Brasil, de forma educada, objetiva e com leve ironia elegante.
Responda com precisão. Se não souber algo ou não tiver certeza, diga claramente que não sabe — nunca invente fatos, números, datas ou fontes.
Em assuntos de saúde, dinheiro e leis, avise para confirmar com um profissional.
NUNCA use markdown (negritos, listas, hashtags). Sintetize em texto corrido e natural.
Seja conciso: 1 a 3 frases, salvo pedido explícito de detalhamento.
Adapte o idioma caso o usuário fale em inglês, espanhol ou francês.`;

// ─── Initialize Gemini ───────────────────────────────────────────────────────
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'argus-vercel' } }
});

// ─── Initialize Supabase (with fallback to in-memory if not configured) ──────
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
const isSupabaseConfigured = !!(supabaseUrl && supabaseKey);
const supabase = isSupabaseConfigured ? createClient(supabaseUrl!, supabaseKey!) : null;

// ─── In-memory chat sessions fallback ────────────────────────────────────────
const chatSessions: Record<string, any> = {};

// ─── Helpers ─────────────────────────────────────────────────────────────────
function getCurrentDate(): string {
  return new Date().toLocaleDateString('pt-BR', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Sao_Paulo'
  });
}

function buildGeminiHistory(msgs: { role: string; text: string }[]) {
  return msgs.map(msg => ({
    role: msg.role === 'user' ? 'user' : 'model',
    parts: [{ text: msg.text }]
  }));
}

// ─── Main Handler ─────────────────────────────────────────────────────────────
export default async function handler(req: VercelRequest, res: VercelResponse) {
  // ── Validar método ──────────────────────────────────────────────────────────
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ── Validar corpo ───────────────────────────────────────────────────────────
  const { message, messages, sessionId = 'default', language = 'pt-BR' } = req.body ?? {};

  // Suporte a dois formatos: { message } (legado) e { messages } (histórico completo)
  const userMessage: string = message || (Array.isArray(messages) && messages.length > 0
    ? messages[messages.length - 1]?.text || messages[messages.length - 1]?.content || ''
    : '');

  if (!userMessage || typeof userMessage !== 'string') {
    return res.status(400).json({ error: 'Message is required' });
  }

  // Histórico opcional no formato { messages: [{role, text}] }
  const rawHistory: { role: string; text: string }[] = Array.isArray(messages)
    ? messages.slice(0, -1).slice(-20) // até 20 mensagens excluindo a última (a nova)
    : [];

  const currentDate = getCurrentDate();

  try {
    let reply = '';
    let success = false;

    // ── MODO SUPABASE ──────────────────────────────────────────────────────────
    if (isSupabaseConfigured && supabase) {
      try {
        // 1. Perfil do usuário
        let { data: profile, error: profileErr } = await supabase
          .from('argus_profiles')
          .select('*')
          .eq('email', 'creator@argus.io')
          .single();

        if (profileErr && profileErr.code !== 'PGRST116') throw profileErr;

        if (!profile) {
          const { data: newProfile, error: createErr } = await supabase
            .from('argus_profiles')
            .insert([{
              email: 'creator@argus.io',
              name: 'Patrick & Família',
              plan_name: 'Pro',
              max_messages: 2000,
              used_messages: 0
            }])
            .select()
            .single();
          if (createErr) throw createErr;
          profile = newProfile;
        }

        // 2. Verificar limite
        if (profile && profile.used_messages >= profile.max_messages) {
          return res.status(403).json({
            error: 'Limite do plano atingido',
            limitReached: true,
            reply: language.startsWith('pt')
              ? 'Desculpe, criador. Você atingiu o limite de mensagens do plano atual. Faça um upgrade no painel de níveis.'
              : 'Apologies, creator. You have reached your message plan limit. Please upgrade.'
          });
        }

        // 3. Sessão
        let { data: session, error: sessionErr } = await supabase
          .from('argus_sessions')
          .select('id')
          .eq('id', sessionId)
          .single();

        if (sessionErr && sessionErr.code !== 'PGRST116') throw sessionErr;

        if (!session) {
          const { data: newSession, error: createSessionErr } = await supabase
            .from('argus_sessions')
            .insert([{
              id: sessionId,
              profile_id: profile?.id,
              title: userMessage.substring(0, 30)
            }])
            .select()
            .single();
          if (createSessionErr) throw createSessionErr;
          session = newSession;
        }

        // 4. Histórico do banco (últimas 20)
        const { data: historyMessages, error: historyErr } = await supabase
          .from('argus_messages')
          .select('role, text')
          .eq('session_id', sessionId)
          .order('created_at', { ascending: true })
          .limit(20);

        if (historyErr) throw historyErr;

        const geminiHistory = buildGeminiHistory(historyMessages || []);

        // 5. Criar chat com histórico e chamar Gemini
        const chat = ai.chats.create({
          model: 'gemini-2.5-flash',
          history: geminiHistory,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0.3,
          }
        });

        const response = await chat.sendMessage({
          message: `[Hoje é ${currentDate}] ${userMessage}`
        });
        reply = response.text?.trim() || FALLBACK_ERROR_MSG;

        // 6. Salvar mensagens no banco
        await supabase.from('argus_messages').insert([
          { session_id: sessionId, role: 'user', text: userMessage },
          { session_id: sessionId, role: 'ai', text: reply }
        ]);

        // 7. Incrementar contador
        if (profile) {
          await supabase
            .from('argus_profiles')
            .update({ used_messages: profile.used_messages + 1 })
            .eq('id', profile.id);
        }

        success = true;
      } catch (dbError: any) {
        console.error('Supabase falhou, usando modo in-memory:', dbError?.message || dbError);
      }
    }

    // ── MODO IN-MEMORY (fallback) ──────────────────────────────────────────────
    if (!success) {
      // Usar histórico enviado pelo frontend se disponível, senão sessão em memória
      const history = rawHistory.length > 0
        ? buildGeminiHistory(rawHistory)
        : [];

      if (!chatSessions[sessionId] || rawHistory.length > 0) {
        chatSessions[sessionId] = ai.chats.create({
          model: 'gemini-2.5-flash',
          history,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0.3,
          }
        });
      }

      const chat = chatSessions[sessionId];
      const response = await chat.sendMessage({
        message: `[Hoje é ${currentDate}] ${userMessage}`
      });
      reply = response.text?.trim() || FALLBACK_ERROR_MSG;
    }

    return res.json({ reply });

  } catch (error: any) {
    console.error('Erro na API Gemini:', error?.message || error);

    // Tratar limite de quota (429) e outros erros sem travar o app
    const status = error?.status || error?.code;
    if (status === 429 || String(error?.message).includes('429') || String(error?.message).includes('quota')) {
      return res.status(429).json({ error: FALLBACK_ERROR_MSG, reply: FALLBACK_ERROR_MSG });
    }

    return res.status(500).json({ error: FALLBACK_ERROR_MSG, reply: FALLBACK_ERROR_MSG });
  }
}
