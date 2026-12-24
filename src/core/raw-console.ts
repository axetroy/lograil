/**
 * Native `console.error` captured at module load, before `Logger.redirectConsole`
 * can replace it. Error reporting through this reference never recurses into
 * the logger.
 */
export const RAW_CONSOLE_ERROR: (...args: unknown[]) => void =
  typeof console !== 'undefined' && typeof console.error === 'function'
    ? console.error.bind(console)
    : () => {};
