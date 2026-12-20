import { Effect } from "effect";
import type { FsError, FsService } from "#git/services.js";
import { textIfPresent } from "./git-io.js";

/** Quote substring → 1-based line numbers where it appears (built in one pass). */
export interface ExecutorLogLineMap {
  lines: string[];
  content: string;
  quoteToLines: Map<string, number[]>;
}

/** Single read + one scan for all trace quotes needed by PASS rows. */
export function buildExecutorLogLineMapForQuotes(
  executorLogPath: string,
  quotes: string[],
): Effect.Effect<ExecutorLogLineMap | null, FsError, FsService> {
  return Effect.map(textIfPresent(executorLogPath), (content) => (content === null ? null : lineMapOf(content, quotes)));
}

function lineMapOf(content: string, quotes: string[]): ExecutorLogLineMap {
  const lines = content.split(/\r?\n/);
  const quoteToLines = new Map<string, number[]>();
  const unique = [...new Set(quotes.filter((q) => q.length > 0))];
  for (const q of unique) quoteToLines.set(q, []);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const quote of unique) {
      if (line.includes(quote)) quoteToLines.get(quote)!.push(i + 1);
    }
  }

  return { lines, content, quoteToLines };
}

export function quoteLineNumbers(map: ExecutorLogLineMap, quote: string): number[] {
  return map.quoteToLines.get(quote) ?? [];
}
