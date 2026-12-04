import type { ToolCall } from '@fluxos/contracts/agentTypes'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Expand a model envelope only. Target lookup, authorization and effects belong to the normal tool lifecycle. */
export function decodeDeferredToolCall(call: ToolCall): ToolCall {
  if (call.name !== 'call_tool') return call
  const envelope = call.arguments
  if (!isPlainObject(envelope)) {
    throw new Error('call_tool arguments must be an object containing name and arguments (or arguments_json)')
  }
  const unexpected = Object.keys(envelope).find(key => key !== 'name' && key !== 'arguments' && key !== 'arguments_json')
  if (unexpected) throw new Error(`Unexpected call_tool parameter: ${unexpected}`)
  if (typeof envelope.name !== 'string' || !envelope.name.trim()) throw new Error('call_tool name must be a nonempty tool name')
  if (envelope.name !== envelope.name.trim()) throw new Error('call_tool name must match the exact tool name without surrounding whitespace')
  if (envelope.name === 'call_tool' || envelope.name === 'tool_search') throw new Error(`call_tool cannot invoke ${envelope.name}`)

  const hasObjectArgs = Object.prototype.hasOwnProperty.call(envelope, 'arguments') && envelope.arguments !== undefined
  const hasJsonArgs = Object.prototype.hasOwnProperty.call(envelope, 'arguments_json') && envelope.arguments_json !== undefined

  if (!hasObjectArgs && !hasJsonArgs) {
    throw new Error('call_tool requires arguments (object) or arguments_json (JSON-encoded object)')
  }

  let decodedArgs: Record<string, unknown>
  if (hasObjectArgs) {
    if (!isPlainObject(envelope.arguments)) {
      throw new Error('call_tool arguments must be a JSON object')
    }
    decodedArgs = { ...envelope.arguments }
  } else {
    if (typeof envelope.arguments_json !== 'string' || !envelope.arguments_json.trim()) {
      throw new Error('call_tool arguments_json must be a JSON-encoded object')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(envelope.arguments_json)
    } catch {
      throw new Error('call_tool arguments_json is not valid JSON')
    }
    if (!isPlainObject(parsed)) {
      throw new Error('call_tool arguments_json must decode to an object')
    }
    decodedArgs = parsed
  }

  return {
    ...call,
    name: envelope.name,
    arguments: decodedArgs,
    modelInvocation: call.modelInvocation ?? { name: call.name, arguments: { ...envelope } },
  }
}
