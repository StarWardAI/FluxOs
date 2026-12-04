import type { ApprovalPolicy, CapabilityProfile, NativeReasoningConfig } from './agentTypes'
import type { SandboxConfig } from './sandboxTypes'

export interface FluxAgentConfig {
  provider: 'openai' | 'anthropic' | 'deepseek' | 'kimi' | 'glm' | 'openrouter' | 'custom'
  apiKey: string
  baseUrl: string
  model: string
  contextWindow: number
  maxTokens: number
  maxOutputTokens?: number
  modelCapabilities?: ModelCapabilities
  modelMetadataSources?: ModelMetadataSource[]
  approvalPolicy: ApprovalPolicy
  capabilityProfile?: CapabilityProfile
  sandbox?: SandboxConfig
  gitEnabled: boolean
  reasoning?: NativeReasoningConfig
  /** Optional role or tier model overrides (e.g. { explorer: '...', fast: '...', balanced: '...' }). */
  subAgentModels?: Record<string, string>
  apiConfigs?: FluxAgentApiConfigProfile[]
  activeApiConfigId?: string
}

export interface ModelPreset {
  id: string
  name: string
  model: string
  provider: FluxAgentProvider
  baseUrl: string
  contextWindow: number
  maxTokens: number
  maxOutputTokens?: number
  reasoning?: NativeReasoningConfig
  description: string
  capabilities?: ModelCapabilities
  metadataSources?: ModelMetadataSource[]
  availability?: 'api' | 'configured'
}

export type ModelMetadataSource = 'api' | 'gateway' | 'models.dev' | 'default'

export interface ModelCapabilities {
  tools?: boolean
  /** Explicit endpoint capability; never inferred from a provider/model name. */
  responsesCustomTools?: boolean
  vision?: boolean
  reasoning?: boolean
  structuredOutput?: boolean
  temperatureSupported?: boolean
  interleavedReasoningField?: string
  inputModalities?: string[]
  outputModalities?: string[]
  supportedParameters?: string[]
  supportedEndpoints?: string[]
  reasoningEfforts?: Array<NonNullable<NativeReasoningConfig['effort']>>
  reasoningDefaultEffort?: NonNullable<NativeReasoningConfig['effort']>
  reasoningDefaultEnabled?: boolean
  reasoningToggle?: boolean
  reasoningMandatory?: boolean
  reasoningSupportsMaxTokens?: boolean
}

export type FluxAgentProvider = FluxAgentConfig['provider']
export type FluxAgentConfigKey = keyof FluxAgentConfig

export interface FluxAgentApiConfigProfile {
  id: string
  name: string
  provider: FluxAgentProvider
  apiKey: string
  baseUrl: string
  model: string
  contextWindow: number
  maxTokens: number
  maxOutputTokens?: number
  modelCapabilities?: ModelCapabilities
  modelMetadataSources?: ModelMetadataSource[]
  reasoning?: NativeReasoningConfig
  subAgentModels?: Record<string, string>
  createdAt: number
  updatedAt: number
}
