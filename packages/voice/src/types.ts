/** Spoken text and its half-open UTF-16 range in the source row. */
export interface Segment {
  key: string;
  start: number;
  end: number;
  text: string;
}

/** Leave this much time for jitter beyond the measured synthesis latency. */
export const CLAUSE_LEAD_MS = 300;
