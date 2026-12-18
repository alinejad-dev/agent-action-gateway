// The only logger Bolt and its Socket Mode client get (design B2). Three rules:
//   1. The level is INFO and stays INFO. debug() prints nothing and setLevel() cannot lower it: Bolt's debug
//      output prints whole payloads (with the verification token and the response_url) and the WebSocket URL.
//   2. Only text is printed. Any object (a payload, a request, a response) becomes "<object omitted>";
//      an Error prints its name and message, never its stack or its fields.
//   3. Every line passes maskSecrets and is kept on one line (no line breaks from outside).
// Only types are imported from Bolt: at run time only src/approvals/boltApp.ts loads it.
import type { Logger, LogLevel } from '@slack/bolt';

/** Where a finished line goes. Default: stderr, like every other log line of the gateway. */
export type LogSink = (level: 'info' | 'warn' | 'error', line: string) => void;

const MAX_LINE = 1000;

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // Slack tokens: app-level (xapp-), bot (xoxb-), user (xoxp-), refresh (xoxe-) and the other xox kinds.
  [/\bx(?:app|ox[a-z])-[A-Za-z0-9-]+/g, '<slack-token>'],
  // The Socket Mode URL carries a one-time ticket.
  [/\bwss?:\/\/\S+/gi, '<websocket-url>'],
  // A response_url can post into the channel for 30 minutes.
  [/\bhttps?:\/\/hooks\.slack\.com\/\S*/gi, '<response-url>'],
  [/\bBearer\s+\S+/gi, 'Bearer <masked>'],
  // The verification token of a payload, written as JSON or as key=value.
  [/(["']?\btoken["']?\s*[:=]\s*["']?)[A-Za-z0-9_.-]+/gi, '$1<masked>'],
];

/** Removes everything that could let someone act as the app or post into the channel. */
export function maskSecrets(text: string): string {
  let masked = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    masked = masked.replace(pattern, replacement);
  }
  return masked;
}

function describeArgument(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    return `${value.name}${typeof code === 'string' ? ` (${code})` : ''}: ${value.message}`;
  }
  return '<object omitted>';
}

/** One log line from Bolt's arguments: text only, masked, one line, at most 1000 characters. */
export function formatLogLine(args: readonly unknown[]): string {
  const joined = args.map(describeArgument).join(' ');
  // Control characters (line breaks included) become spaces: one entry is always one line.
  const oneLine = maskSecrets(joined).replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return oneLine.length > MAX_LINE ? `${oneLine.slice(0, MAX_LINE)}...` : oneLine;
}

const stderrSink: LogSink = (level, line) => {
  console.error(`[slack] ${level.toUpperCase()} ${line}`);
};

/** The masking logger for Bolt (App option "logger"). */
export function createSlackLogger(sink: LogSink = stderrSink): Logger {
  return {
    debug: () => {
      // Never printed (rule 1).
    },
    info: (...args: unknown[]) => sink('info', formatLogLine(args)),
    warn: (...args: unknown[]) => sink('warn', formatLogLine(args)),
    error: (...args: unknown[]) => sink('error', formatLogLine(args)),
    setLevel: () => {
      // Ignored on purpose: nothing may switch on debug output (rule 1).
    },
    // LogLevel is a string enum ("info"); only its type is imported (see the header).
    getLevel: () => 'info' as unknown as LogLevel,
    setName: () => {
      // Bolt names its parts with this; the prefix "[slack]" is enough and keeps lines short.
    },
  };
}