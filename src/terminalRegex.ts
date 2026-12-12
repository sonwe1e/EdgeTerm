import { iterateMatches, SEARCH_HIGHLIGHT_LIMIT } from "./terminalSearch";

/** Character offsets in a logical (possibly wrapped) terminal line. */
export interface RegexPosition {
  row: number;
  offset: number;
}

export interface RegexMatch {
  row: number;
  start: number;
  end: number;
}

export interface RegexRequest {
  source: string;
  flags: string;
  wholeWord: boolean;
  lines: { row: number; text: string; min: number; max: number }[];
  selection: { start: RegexPosition; end: RegexPosition } | null;
  forward: boolean;
  incremental: boolean;
  /** Output refresh keeps the current match, without selecting another one. */
  refresh: boolean;
}

export interface RegexResponse {
  matches: RegexMatch[];
  target: RegexMatch | null;
}

const compare = (match: RegexMatch, position: RegexPosition) =>
  match.row - position.row || match.start - position.offset;

/** Runs only in the worker in production; never evaluate arbitrary regexes on the UI thread. */
export function searchRegex(request: RegexRequest): RegexResponse {
  const pattern = new RegExp(request.source, request.flags);
  const matches: RegexMatch[] = [];
  let last: RegexMatch | null = null;
  let target: RegexMatch | null = null;
  const { selection, forward, incremental, refresh } = request;
  const from = forward && !incremental && !refresh ? selection?.end : selection?.start;
  for (const line of request.lines) {
    for (const [start, end] of iterateMatches(line.text, pattern, request.wholeWord)) {
      if (start < line.min || end > line.max) continue;
      const match = { row: line.row, start, end };
      last = match;
      if (matches.length < SEARCH_HIGHLIGHT_LIMIT) matches.push(match);
      const order = from ? compare(match, from) : 1;
      if (refresh) {
        if (order === 0 && selection?.end.row === line.row && selection.end.offset === end) {
          target = match;
        }
      } else if (forward) {
        if (order >= 0) target ??= match;
      } else if (order < 0 || (incremental && order === 0)) {
        target = match;
      }
      // Past the boundary, only a backwards wrap still needs the last hit.
      if (matches.length === SEARCH_HIGHLIGHT_LIMIT && order >= 0 && (refresh || target)) {
        return { matches, target };
      }
    }
  }
  if (!refresh) target ??= forward ? (matches[0] ?? null) : last;
  return { matches, target };
}
