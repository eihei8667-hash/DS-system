import { operationError } from './errors.mjs';

// This registry remains in-process. Model output never chooses a destination or invokes operations.
export class ToolRegistry {
  #tools = new Map();

  add(name, handler) {
    if (this.#tools.has(name)) throw operationError('TOOL_ALREADY_REGISTERED');
    this.#tools.set(name, handler);
    return this;
  }

  run(name, input) {
    const handler = this.#tools.get(name);
    if (!handler) throw operationError('TOOL_NOT_REGISTERED');
    return handler(input);
  }
}

export function outputAllowed(text, protectedValues) {
  const suspicious = /(?:\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{15,}|\bsk-[A-Za-z0-9_-]{16,}|\b(?:SESSDATA|bili_jct|access_token|api[_-]?key)\s*[:=]\s*[^\s,;]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
  return !suspicious.test(text) && !protectedValues.some(value => value.length >= 4 && text.includes(value));
}
