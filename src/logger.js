const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level = process.env.LOG_LEVEL || 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function log(levelName, message, fields) {
    if ((LEVELS[levelName] ?? 0) < threshold) return;
    const stamp = new Date().toISOString();
    let line = `[${stamp}] ${levelName.toUpperCase().padEnd(5)} ${message}`;
    if (fields !== undefined) {
      try {
        line += ` ${typeof fields === 'string' ? fields : JSON.stringify(fields)}`;
      } catch {
        line += ' [unserializable fields]';
      }
    }
    const stream = levelName === 'error' || levelName === 'warn' ? process.stderr : process.stdout;
    stream.write(`${line}\n`);
  }

  return {
    debug: (message, fields) => log('debug', message, fields),
    info: (message, fields) => log('info', message, fields),
    warn: (message, fields) => log('warn', message, fields),
    error: (message, fields) => log('error', message, fields),
  };
}
