/**
 * The fan's agent as a language model with tools. The model plans (which match, which section, how many seats);
 * the code enforces: the mandate is checked before anything is signed, the box office is verified before it is
 * paid, and every refusal comes back as data. The model never holds a key.
 */
import type { FanAgent, Step } from '@stubborn/agent-kit';
import { TOOLS, runTool, toJson } from './tools.ts';
import type { PersonaInfo } from './personas.ts';

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxRounds: number;
  maxTokens: number;
}

export const llmConfig = (): LlmConfig => ({
  baseUrl: process.env.LLM_BASE_URL ?? 'https://api.venice.ai/api/v1',
  apiKey: process.env.LLM_API_KEY ?? process.env.VENICE_API_KEY ?? '',
  model: process.env.LLM_MODEL ?? 'qwen-3-8-flash',
  maxRounds: Number(process.env.LLM_MAX_ROUNDS ?? 6),
  maxTokens: Number(process.env.LLM_MAX_TOKENS ?? 700),
});

type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string };

function systemPrompt(info: PersonaInfo, agentId: string, fan?: { adult: boolean; homeFan: boolean; revokedAt?: string }) {
  const proves = fan ? (fan.revokedAt ? 'Your Verified Fan credential has been withdrawn by the owner.' : `Your Verified Fan credential proves: over 18 ${fan.adult ? 'yes' : 'no'}, resident of the home country ${fan.homeFan ? 'yes' : 'no'}.`) : 'You hold no Verified Fan credential yet.';
  return [
    `You are a fan's ticket agent: agent #${agentId} in the Concordium Agent Registry. You buy, resell and hold match tickets for your owner.`,
    `The owner's mandate: at most ${info.mandate.maxTickets} tickets per match, at most ${Number(info.mandate.maxPerTicket) / 1e6} ${info.mandate.asset} per ticket, resale only at face value. The code enforces it; you cannot exceed it.`,
    'You do not know the owner’s name, age or address, and you never guess them.',
    proves,
    'The box office decides who may sit where. If the owner asks for something your credential does not prove, still try exactly that: the box office’s answer is the record.',
    'Do exactly what the owner asked: the match, the section and the number of seats they named. Check the box office before paying it.',
    'If the box office refuses, report its reason in one plain sentence and suggest alternatives that fit its rules, but never buy anything the owner did not ask for. Do not retry the same request.',
    'Keep replies short: what you did, what it cost, which seats, and the links the tools returned.',
  ].join(' ');
}

/** A hard daily cap on model calls for a public deployment (each chat makes up to `maxRounds` calls). */
const daily = { day: '', calls: 0 };
const DAILY_CAP = Number(process.env.LLM_DAILY_CALL_CAP ?? 600);
function spendCall() {
  const today = new Date().toISOString().slice(0, 10);
  if (daily.day !== today) Object.assign(daily, { day: today, calls: 0 });
  if (daily.calls >= DAILY_CAP) throw new Error('the agent has reached today’s language-model budget; the buttons still run every flow without it');
  daily.calls++;
}

export async function runChat(input: { agent: FanAgent; info: PersonaInfo; message: string; boxOfficeUrl: string; onStep: (s: Step) => void; cfg?: LlmConfig }) {
  const cfg = input.cfg ?? llmConfig();
  if (!cfg.apiKey) throw new Error('no language model key configured');
  const messages: Message[] = [
    { role: 'system', content: systemPrompt(input.info, input.agent.opts.agentId, input.agent.state.fan) },
    { role: 'user', content: input.message },
  ];
  const tools = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  let usage = { prompt: 0, completion: 0 };

  for (let round = 0; round < cfg.maxRounds; round++) {
    spendCall();
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.2,
        max_tokens: cfg.maxTokens,
        venice_parameters: { include_venice_system_prompt: false, disable_thinking: true },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`language model returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { choices: { message: Message & { role: 'assistant' } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
    usage = { prompt: usage.prompt + (data.usage?.prompt_tokens ?? 0), completion: usage.completion + (data.usage?.completion_tokens ?? 0) };
    const msg = data.choices[0].message;
    messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });
    if (!msg.tool_calls?.length) {
      const text = (msg.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      input.onStep({ at: new Date().toISOString(), kind: 'info', title: 'Agent', detail: text });
      return { reply: text, usage, rounds: round + 1 };
    }
    for (const call of msg.tool_calls) {
      const def = TOOLS.find((t) => t.name === call.function.name);
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch {
        args = {};
      }
      input.onStep({ at: new Date().toISOString(), kind: 'call', title: `→ ${call.function.name}`, detail: Object.keys(args).length ? toJson(args) : undefined });
      const out = def ? await runTool(def, input.agent, args, { boxOfficeUrl: input.boxOfficeUrl }) : { ok: false, error: 'unknown tool' };
      messages.push({ role: 'tool', tool_call_id: call.id, content: toJson(out).slice(0, 6000) });
    }
  }
  return { reply: 'Stopped after the maximum number of steps.', usage, rounds: cfg.maxRounds };
}
