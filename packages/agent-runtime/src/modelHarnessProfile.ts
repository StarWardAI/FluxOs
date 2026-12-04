export type ModelHarnessFamily = 'deepseek' | 'anthropic' | 'openai-codex' | 'general'

export interface ResolveModelHarnessProfileInput {
  provider?: string
  modelId?: string
}

export interface ModelHarnessProfile {
  family: ModelHarnessFamily
  guidance: string
  section: string
}

const HARNESS_GUIDANCE: Record<ModelHarnessFamily, string> = {
  deepseek: [
    '- Rely on native reasoning; emit zero mid-loop narration or step-by-step commentary between tool calls.',
    '- Batch all independent read, search, and check calls in one turn; sequence only true data dependencies.',
    '- Check `Process exited with code N` before rerunning commands; stop immediately once targeted checks pass.',
  ].join('\n'),
  'openai-codex': [
    '- Favor wide parallel discovery batches and cohesive `apply_patch` or `edit_file` updates over incremental micro-turns.',
    '- Run the narrowest targeted check that proves the change; skip redundant reruns when inputs have not changed.',
    '- Keep final answers terse, factual, and anchored to exact file paths and verification outcomes.',
  ].join('\n'),
  anthropic: [
    '- Execute calmly with flat, minimal tool turns; avoid speculative abstractions, extra files, or unrequested cleanup.',
    '- Read exact target context before editing and verify high-signal edge cases before concluding.',
    '- State conclusions, changed paths, and remaining risks plainly without preamble or recap.',
  ].join('\n'),
  general: [
    '- Follow a tight loop: locate exact evidence -> apply minimal targeted changes -> verify outcome -> report concisely.',
    '- Batch independent read-only calls per turn and ground every claim in observed tool output.',
  ].join('\n'),
}

const THIRD_PARTY_GENERAL_MODEL_RE =
  /(?:^|[/:_-])(?:gemini|qwen|qwq|glm|kimi|moonshot|yi|llama|mistral|mixtral|pixtral|codestral|grok|minimax|doubao|ernie|hunyuan|baichuan|step)(?:$|[/:._-\d])/i

const OPENAI_CODEX_MODEL_RE =
  /(?:^|[/:_-])(?:codex|gpt-\d+[\w.-]*|chatgpt-[\w.-]*|o[1-9]\d*(?:$|[-_.][\w.-]*))(?:$|[/:_-])/i

export function resolveModelHarnessFamily(input: ResolveModelHarnessProfileInput = {}): ModelHarnessFamily {
  const model = (input.modelId ?? '').trim().toLowerCase()
  const provider = (input.provider ?? '').trim().toLowerCase()

  if (model) {
    if (model.includes('deepseek')) return 'deepseek'
    if (model.includes('claude')) return 'anthropic'
    if (OPENAI_CODEX_MODEL_RE.test(model) || model.includes('codex')) return 'openai-codex'
    if (THIRD_PARTY_GENERAL_MODEL_RE.test(model)) return 'general'
  }

  if (provider.includes('deepseek')) return 'deepseek'
  if (provider.includes('anthropic')) return 'anthropic'
  if (provider === 'openai' || provider.includes('codex')) return 'openai-codex'

  return 'general'
}

export function resolveModelHarnessProfile(input: ResolveModelHarnessProfileInput = {}): ModelHarnessProfile {
  const family = resolveModelHarnessFamily(input)
  const guidance = HARNESS_GUIDANCE[family]
  return {
    family,
    guidance,
    section: `<model_harness_profile family="${family}">\n${guidance}\n</model_harness_profile>`,
  }
}
