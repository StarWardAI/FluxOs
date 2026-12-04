export type CodeNavigationOperation =
  | 'definition'
  | 'references'
  | 'hover'
  | 'documentSymbols'
  | 'workspaceSymbols'
  | 'implementations'
  | 'diagnostics'

export interface CodeNavigationRequest {
  operation: CodeNavigationOperation
  path: string
  /** One-based lines and UTF-16 columns. */
  line?: number
  column?: number
  query?: string
  projectPath?: string
  sourceVersion?: string
  projectVersion?: string
  offset?: number
  limit?: number
  signal?: AbortSignal
}

export interface CodeLocation {
  path: string
  line: number
  column: number
  endLine: number
  /** Exclusive, one-based UTF-16 column. */
  endColumn: number
  sourceVersion: string
  preview: string
  name?: string
  code?: number
  category?: 'error' | 'warning' | 'suggestion' | 'message'
  message?: string
  isWriteAccess?: boolean
}

export type SupportedNavigationLanguage =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'cpp'
  | 'csharp'
  | 'swift'
  | 'unsupported'

export interface CodeNavigationResult {
  operation: CodeNavigationRequest['operation']
  status: 'semantic' | 'structural' | 'unsupported' | 'unavailable'
  language: SupportedNavigationLanguage
  path: string
  locations: CodeLocation[]
  workspaceRoot: string
  compilerVersion?: string
  projectPath?: string
  inferredProject: boolean
  sourceVersion?: string
  projectVersion?: string
  capturedAt: string
  filesAnalyzed: number
  total: number
  totalIsExact: boolean
  truncated: boolean
  nextOffset?: number
  issues: string[]
  warning: string
  fallback?: { tool: 'search_content'; path: string; semantic: false }
}

export interface RepoMapRequest {
  path?: string
  focusFiles?: string[]
  query?: string
  maxTokens?: number
  maxChars?: number
  signal?: AbortSignal
}

export interface RepoMapResult {
  scope: string
  filesScanned: number
  filesIncluded: number
  symbolsExtracted: number
  graphEdges: number
  tokenEstimate: number
  maxTokens: number
  truncated: boolean
  rendered: string
}
