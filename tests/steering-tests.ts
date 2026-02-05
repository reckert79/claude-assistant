/**
 * STEERING TESTS - Integration tests for streaming input pattern
 *
 * These tests validate that mid-turn message injection (steering) works correctly
 * with the Claude Agent SDK TypeScript.
 *
 * KEY CONCEPTS:
 * 1. Streaming input: query() accepts AsyncIterable<SDKUserMessage> as prompt
 * 2. Messages yielded to the generator are processed by Claude between tool calls
 * 3. Multiple messages during a turn merge into ONE ResultMessage
 * 4. pendingQueries counter MUST reset to 0 on result (not -=1)
 *
 * Run with: npx tsx tests/steering-tests.ts
 */

import { query, type SDKUserMessage, type SDKMessage, type SDKResultMessage, type Query } from '@anthropic-ai/claude-agent-sdk';

// Test configuration
const TEST_MODEL = 'haiku';  // Use haiku to save money during testing
const WORK_DIR = process.env.HOME + '/claude-assistant';

// Helper to create a deferred promise
function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Simple async queue for message injection
class MessageQueue {
  private queue: SDKUserMessage[] = [];
  private waiters: Array<(msg: SDKUserMessage) => void> = [];
  private closed = false;

  push(msg: SDKUserMessage): void {
    if (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter(msg);
    } else {
      this.queue.push(msg);
    }
  }

  async pop(): Promise<SDKUserMessage | null> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    if (this.closed) return null;

    return new Promise<SDKUserMessage | null>((resolve) => {
      this.waiters.push(resolve as (msg: SDKUserMessage) => void);
    });
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters) {
      (waiter as (msg: SDKUserMessage | null) => void)(null);
    }
    this.waiters = [];
  }
}

/**
 * TestSession - Infrastructure for steering tests
 *
 * Creates a long-lived query stream that accepts mid-turn message injection.
 * Uses AsyncIterable<SDKUserMessage> as the prompt to enable streaming input.
 */
class TestSession {
  private pendingQueries = 0;
  private peakPendingQueries = 0;
  private messageQueue = new MessageQueue();
  private allText: string[] = [];
  private allToolUses: string[] = [];
  private resultCount = 0;
  private queryInstance: Query | null = null;
  private running = false;
  private sessionId = '';
  private receiverDone = createDeferred<void>();
  private firstResultReceived = createDeferred<void>();

  get pendingCount(): number {
    return this.pendingQueries;
  }

  get peakPendingCount(): number {
    return this.peakPendingQueries;
  }

  get collectedText(): string[] {
    return this.allText;
  }

  get collectedToolUses(): string[] {
    return this.allToolUses;
  }

  get results(): number {
    return this.resultCount;
  }

  get isBusy(): boolean {
    return this.pendingQueries > 0;
  }

  /**
   * Inject a message into the running query
   * This increments pendingQueries and pushes to the queue
   */
  inject(text: string): void {
    this.pendingQueries++;
    if (this.pendingQueries > this.peakPendingQueries) {
      this.peakPendingQueries = this.pendingQueries;
    }

    const msg: SDKUserMessage = {
      type: 'user',
      session_id: this.sessionId,
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null
    };

    this.messageQueue.push(msg);
    console.log(`  [INJECT] pendingQueries=${this.pendingQueries}, msg=${text.substring(0, 50)}...`);
  }

  /**
   * Create the async generator that yields messages from our queue
   */
  private async *messageStream(): AsyncGenerator<SDKUserMessage, void, unknown> {
    while (this.running) {
      const msg = await this.messageQueue.pop();
      if (msg === null) break;
      yield msg;
    }
  }

  /**
   * Start the session - launches receiver loop and returns when first result is received
   */
  async start(): Promise<void> {
    this.running = true;
    this.pendingQueries = 0;
    this.peakPendingQueries = 0;
    this.allText = [];
    this.allToolUses = [];
    this.resultCount = 0;

    // Start the query with our message stream
    this.queryInstance = query({
      prompt: this.messageStream(),
      options: {
        model: TEST_MODEL,
        cwd: WORK_DIR,
        permissionMode: 'bypassPermissions',
        maxTurns: 50,
        systemPrompt: `You are a test assistant. Follow instructions exactly.
When asked to "say X", respond with exactly X in your text.
When asked to run bash commands, execute them.
Be concise.`
      }
    });

    // Start receiver loop in background
    this.receiveLoop();
  }

  /**
   * Receiver loop - continuously consumes messages from the query
   */
  private async receiveLoop(): Promise<void> {
    try {
      for await (const message of this.queryInstance!) {
        this.handleMessage(message);

        if (message.type === 'result') {
          // CRITICAL: Reset to 0, not decrement
          this.pendingQueries = 0;
          this.resultCount++;
          this.firstResultReceived.resolve();
        }
      }
    } catch (e) {
      console.error('Receiver error:', e);
    } finally {
      this.running = false;
      this.receiverDone.resolve();
    }
  }

  /**
   * Process incoming messages
   */
  private handleMessage(msg: SDKMessage): void {
    if (msg.type === 'system' && 'session_id' in msg) {
      this.sessionId = msg.session_id;
    }

    if (msg.type === 'assistant' && 'message' in msg) {
      const content = (msg as any).message?.content || [];
      for (const block of content) {
        if (block.type === 'text') {
          this.allText.push(block.text);
          console.log(`  [RECV] text: ${block.text.substring(0, 60)}...`);
        } else if (block.type === 'tool_use') {
          this.allToolUses.push(`${block.name}: ${JSON.stringify(block.input).substring(0, 50)}`);
          console.log(`  [RECV] tool: ${block.name}`);
        }
      }
    }

    if (msg.type === 'result') {
      const result = msg as SDKResultMessage;
      console.log(`  [RECV] RESULT: subtype=${result.subtype}, turns=${result.num_turns}`);
    }
  }

  /**
   * Wait for the current turn to complete (result received)
   */
  async waitForResult(timeoutMs: number = 60000): Promise<void> {
    const timeout = new Promise<void>((_, reject) =>
      setTimeout(() => reject(new Error('Timeout waiting for result')), timeoutMs)
    );
    await Promise.race([this.firstResultReceived.promise, timeout]);
    // Reset for next result
    this.firstResultReceived = createDeferred<void>();
  }

  /**
   * Stop the session
   */
  async stop(): Promise<void> {
    this.running = false;
    this.messageQueue.close();
    if (this.queryInstance) {
      this.queryInstance.close();
    }
    await this.receiverDone.promise;
  }

  /**
   * Check if text appears in collected output
   */
  hasText(needle: string): boolean {
    return this.allText.some(t => t.includes(needle));
  }
}

// ==================== TEST UTILITIES ====================

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

// ==================== INTEGRATION TESTS ====================

/**
 * TEST 1: Basic Steering
 * Proves mid-turn injection works
 */
async function test1_basicSteering(): Promise<void> {
  console.log('\n=== TEST 1: Basic Steering ===');

  const session = new TestSession();
  await session.start();

  try {
    // Send first message - a bash command that takes time
    session.inject('run bash: sleep 4 && echo QUERY1_DONE');

    // Wait 1 second, then inject another message while bash is sleeping
    await sleep(1000);
    session.inject('say STEERING_WORKS');

    // Wait for result
    await session.waitForResult(30000);

    // Assertions
    assert(session.hasText('STEERING_WORKS'), 'Should contain STEERING_WORKS');
    assert(session.results === 1, `Should have 1 result (merged turn), got ${session.results}`);

    console.log('TEST 1 PASSED ✓');
  } finally {
    await session.stop();
  }
}

/**
 * TEST 2: Rapid Interleaving
 * Proves multiple mid-turn messages all arrive
 */
async function test2_rapidInterleaving(): Promise<void> {
  console.log('\n=== TEST 2: Rapid Interleaving ===');

  const session = new TestSession();
  await session.start();

  try {
    // Send bash command that loops with delays
    session.inject('bash: for i in 1 2 3; do sleep 2; echo $i; done');

    // Inject messages at different times during the loop
    await sleep(1000);
    session.inject('say MSG_A');

    await sleep(2000);  // t=3s
    session.inject('say MSG_B');

    await sleep(2000);  // t=5s
    session.inject('say MSG_C');

    // Wait for result
    await session.waitForResult(30000);

    // Assertions - all 3 markers should appear
    assert(session.hasText('MSG_A'), 'Should contain MSG_A');
    assert(session.hasText('MSG_B'), 'Should contain MSG_B');
    assert(session.hasText('MSG_C'), 'Should contain MSG_C');
    assert(session.results === 1, `Should have 1 result (merged turn), got ${session.results}`);

    console.log('TEST 2 PASSED ✓');
  } finally {
    await session.stop();
  }
}

/**
 * TEST 3: Mid-Tool Redirect
 * Proves Claude finishes current tool chain before addressing redirect
 */
async function test3_midToolRedirect(): Promise<void> {
  console.log('\n=== TEST 3: Mid-Tool Redirect ===');

  const session = new TestSession();
  await session.start();

  try {
    // Send multi-step bash task
    session.inject('do 4 bash steps: 1) ls, 2) sleep 3, 3) echo step3, 4) echo ALL_DONE');

    // At t=1.5s, try to redirect
    await sleep(1500);
    session.inject('STOP. say REDIRECTED');

    // Wait for result
    await session.waitForResult(30000);

    // Assertions - Claude should finish chain THEN address redirect
    assert(session.hasText('ALL_DONE'), 'Should complete all steps (ALL_DONE)');
    assert(session.hasText('REDIRECTED'), 'Should then address redirect');

    console.log('TEST 3 PASSED ✓');
  } finally {
    await session.stop();
  }
}

/**
 * TEST 4: Pending Counter Sequential
 * Proves counter goes 0→1→0 on single query+result
 */
async function test4_pendingCounterSequential(): Promise<void> {
  console.log('\n=== TEST 4: Pending Counter Sequential ===');

  const session = new TestSession();
  await session.start();

  try {
    // First message
    session.inject('say TEST_1');
    assert(session.pendingCount >= 1, 'pendingQueries should be >= 1 after inject');

    await session.waitForResult(15000);
    assert(session.pendingCount === 0, `pendingQueries should be 0 after result, got ${session.pendingCount}`);

    // Second message
    session.inject('say TEST_2');
    assert(session.pendingCount >= 1, 'pendingQueries should be >= 1 after second inject');

    await session.waitForResult(15000);
    assert(session.pendingCount === 0, `pendingQueries should be 0 after second result, got ${session.pendingCount}`);

    console.log('TEST 4 PASSED ✓');
  } finally {
    await session.stop();
  }
}

/**
 * TEST 5: Pending Counter Rapid - THE CRITICAL BUG TEST
 * Proves counter resets to 0 (not -=1) on ResultMessage
 */
async function test5_pendingCounterRapid(): Promise<void> {
  console.log('\n=== TEST 5: Pending Counter Rapid (CRITICAL BUG TEST) ===');

  const session = new TestSession();
  await session.start();

  try {
    // Send first message that takes a while
    session.inject('sleep 2 && echo R1');

    // Rapidly inject more messages
    await sleep(300);
    session.inject('say R2');

    await sleep(300);
    session.inject('say R3');

    // Record peak - should be 3
    console.log(`  Peak pendingQueries: ${session.peakPendingCount}`);
    assert(session.peakPendingCount >= 3, `Peak should be >= 3, got ${session.peakPendingCount}`);

    // Wait for result
    await session.waitForResult(30000);

    // CRITICAL: Must be 0, NOT 2 (if using -=1 it would be 2)
    assert(session.pendingCount === 0, `pendingQueries MUST be 0 after result, got ${session.pendingCount}. This catches the -=1 vs =0 bug!`);

    console.log('TEST 5 PASSED ✓');
  } finally {
    await session.stop();
  }
}

/**
 * TEST 6: Conversation Coherence
 * Proves context survives interleaving
 */
async function test6_conversationCoherence(): Promise<void> {
  console.log('\n=== TEST 6: Conversation Coherence ===');

  const session = new TestSession();
  await session.start();

  try {
    // First turn: remember a number
    session.inject('remember the number 42');
    await session.waitForResult(15000);

    // Second turn: start a long task and ask about the number mid-task
    session.inject('bash: for i in 1 2 3; do sleep 1; echo $i; done');

    await sleep(1500);
    session.inject('what number did i tell you to remember?');

    await session.waitForResult(30000);

    // Should recall 42
    assert(session.hasText('42'), 'Should recall the number 42');

    console.log('TEST 6 PASSED ✓');
  } finally {
    await session.stop();
  }
}

// ==================== UNIT TESTS (No API) ====================

/**
 * FakeSDKClient for unit testing without API calls
 */
class FakeSDKClient {
  private pendingQueries = 0;
  private errorCount = 0;
  private maxErrors = 3;

  async query(): Promise<void> {
    this.pendingQueries++;
  }

  onResult(): void {
    // CORRECT: reset to 0
    this.pendingQueries = 0;
  }

  onResultBuggy(): void {
    // BUGGY: decrement
    this.pendingQueries--;
  }

  onError(): boolean {
    this.errorCount++;
    return this.errorCount < this.maxErrors;
  }

  get pending(): number {
    return this.pendingQueries;
  }

  get isBusy(): boolean {
    return this.pendingQueries > 0;
  }

  reset(): void {
    this.pendingQueries = 0;
    this.errorCount = 0;
  }
}

function runUnitTests(): void {
  console.log('\n=== UNIT TESTS (No API) ===');

  const client = new FakeSDKClient();

  // Test: counter goes 0→1→0 on single query+result
  console.log('Unit Test 1: Single query cycle');
  assert(client.pending === 0, 'Should start at 0');
  client.query();
  assert(client.pending === 1, 'Should be 1 after query');
  client.onResult();
  assert(client.pending === 0, 'Should be 0 after result');
  console.log('  PASSED ✓');

  // Test: counter goes 0→1→2→3→0 on 3 rapid queries + 1 result
  console.log('Unit Test 2: Multiple queries, single result');
  client.reset();
  client.query();
  client.query();
  client.query();
  assert(client.pending === 3, 'Should be 3 after 3 queries');
  client.onResult();
  assert(client.pending === 0, 'Should be 0 after result (NOT 2)');
  console.log('  PASSED ✓');

  // Test: buggy decrement shows the bug
  console.log('Unit Test 3: Buggy decrement (demonstrating the bug)');
  client.reset();
  client.query();
  client.query();
  client.query();
  client.onResultBuggy();
  assert(client.pending === 2, 'Buggy version would leave pending=2');
  console.log('  PASSED ✓ (demonstrated the bug we must avoid)');

  // Test: is_busy matches counter > 0
  console.log('Unit Test 4: isBusy matches pending > 0');
  client.reset();
  assert(client.isBusy === false, 'Should not be busy when pending=0');
  client.query();
  assert(client.isBusy === true, 'Should be busy when pending>0');
  client.onResult();
  assert(client.isBusy === false, 'Should not be busy after result');
  console.log('  PASSED ✓');

  // Test: 3 errors kill session
  console.log('Unit Test 5: Error recovery');
  client.reset();
  assert(client.onError() === true, 'Should recover from 1st error');
  assert(client.onError() === true, 'Should recover from 2nd error');
  assert(client.onError() === false, 'Should die on 3rd error');
  console.log('  PASSED ✓');

  console.log('\nAll unit tests passed!');
}

// ==================== MAIN ====================

async function main(): Promise<void> {
  console.log('STEERING TESTS - Claude Agent SDK TypeScript');
  console.log('============================================');
  console.log(`Model: ${TEST_MODEL}`);
  console.log(`Working directory: ${WORK_DIR}`);

  // Run unit tests first (no API calls)
  runUnitTests();

  // Run integration tests
  console.log('\n\nINTEGRATION TESTS (API calls - using haiku)');
  console.log('============================================');

  const tests = [
    test1_basicSteering,
    test2_rapidInterleaving,
    test3_midToolRedirect,
    test4_pendingCounterSequential,
    test5_pendingCounterRapid,
    test6_conversationCoherence,
  ];

  let passed = 0;
  let failed = 0;

  for (const test of tests) {
    try {
      await test();
      passed++;
    } catch (e) {
      console.error(`FAILED: ${e}`);
      failed++;
    }
  }

  console.log('\n============================================');
  console.log(`RESULTS: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});
