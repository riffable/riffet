// Shared SSE parser and hub lifecycle tracker for the cli-compat mock-llm split suites.
//
// This file is intentionally NOT named *.test.ts: vitest only collects *.test.ts (see
// vitest.config.ts include). createHubTracker keeps the active-hub list local to each test
// file, and every cli-compat-mock-llm*.test.ts runs its own afterEach cleanup.
import { MockLlmHub } from '../../scripts/cli-compat/mock-llm/index.js';

export interface ParsedSseEvent {
  event?: string;
  data: string;
}

export function parseSseFrames(raw: string): ParsedSseEvent[] {
  const frames: ParsedSseEvent[] = [];
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: dataLines.join('\n') });
    }
  }
  return frames;
}

export interface HubTracker {
  startHub(options?: ConstructorParameters<typeof MockLlmHub>[0]): Promise<MockLlmHub>;
  cleanupHubs(): Promise<void>;
}

export function createHubTracker(): HubTracker {
  const activeHubs: MockLlmHub[] = [];

  const startHub = async (options?: ConstructorParameters<typeof MockLlmHub>[0]): Promise<MockLlmHub> => {
    const hub = new MockLlmHub(options);
    activeHubs.push(hub);
    await hub.start();
    return hub;
  };

  const cleanupHubs = async () => {
    while (activeHubs.length > 0) {
      const hub = activeHubs.pop()!;
      await hub.close();
    }
  };

  return { startHub, cleanupHubs };
}
