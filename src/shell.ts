/** Literal arguments for the user's shell; never include a connection password. */
export function shellArgument(value: string): string {
  return process.platform === 'win32' ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/'/g, "'\\''")}'`;
}

/** `value` as it is when every shell reads it as one literal word, else quoted. */
export function shellWord(value: string): string {
  return /^[\w./@:-]+$/.test(value) ? value : shellArgument(value);
}
