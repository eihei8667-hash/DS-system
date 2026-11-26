export function operationError(code, delivery = 'rejected') {
  return Object.assign(new Error(code), { code, delivery });
}

export function safeCode(error, fallback = 'OPERATION_FAILED') {
  const code = error?.code;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{2,49}$/.test(code)
    ? code.replace(/[.-]/g, '_').toUpperCase()
    : fallback;
}
