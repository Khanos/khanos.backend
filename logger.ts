import { AsyncLocalStorage } from 'node:async_hooks';

interface LogRecord {
  event: string;
  requestId?: string;
  method?: string;
  route?: string;
  status?: number;
  durationMs?: number;
  dependency?: string;
  operation?: string;
  outcome?: string;
  code?: string;
  [key: string]: unknown;
}

export type Logger = (record: LogRecord) => void;

export const requestContext = new AsyncLocalStorage<string>();
// A strict allowlist prevents exception text, raw paths, headers and URLs from escaping.
const fields = [
  'event',
  'requestId',
  'method',
  'route',
  'status',
  'durationMs',
  'dependency',
  'operation',
  'outcome',
  'code',
] as const;

export function createLogger(sink: (line: string) => void = console.log): Logger {
  return (record: LogRecord) => {
    const safe: Record<string, unknown> = { requestId: requestContext.getStore(), ...record };
    sink(
      JSON.stringify(
        Object.fromEntries(fields.filter((key) => safe[key] !== undefined).map((key) => [key, safe[key]])),
      ),
    );
  };
}
