/**
 * Steering Tests for TS SDK
 *
 * Purpose: Empirically validate how @anthropic-ai/claude-agent-sdk handles
 * concurrent message injection during active sessions.
 *
 * Key questions to answer:
 * 1. Does query() with generator poll between tool calls or only at turn boundaries?
 * 2. Does streamInput() let you inject mid-turn?
 * 3. What happens when you queue messages while busy?
 *
 * Run: npx tsx tests/test_steering.ts
 * Or single test: npx tsx tests/test_steering.ts --test 1
 */

import { query, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

// Simple timestamped logger
function log(label: string, msg: string) {
  const now = new Date().toISOString().slice(11, 23);
  console.log(`[${now}] [${label}] ${msg}`);
}

// Helper to create SDKUserMessage
function createUserMessage(content: string, sessionId: string): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: sessionId,
  };
}

// Async generator that yields messages from a queue
class MessageQueue {
  private queue: SDKUserMessage[] = [];
  private resolvers: Array<(value: IteratorResult<SDKUserMessage, void>) => void> = [];
  private done = false;

  push(msg: SDKUserMessage) {
    if (this.resolvers.length > 0) {
      const resolve = this.resolvers.shift()!;
      resolve({ value: msg, done: false });
    } else {
      this.queue.push(msg);
    }
  }

  close() {
    this.done = true;
    // Resolve all pending with done
    for (const resolve of this.resolvers) {
      resolve({ value: undefined as any, done: true });
    }
    this.resolvers = [];
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (!this.done) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
      } else {
        // Wait for next push
        const msg = await new Promise<IteratorResult<SDKUserMessage, void>>((resolve) => {
          this.resolvers.push(resolve);
        });
        if (msg.done) return;
        yield msg.value;
      }
    }
    // Drain remaining
    while (this.queue.length > 0) {
      yield this.queue.shift()!;
    }
  }
}

// Message collector for analysis
interface CollectedMessage {
  timestamp: number;
  type: string;
  subtype?: string;
  content?: string;
}

function collectMessage(msg: SDKMessage): CollectedMessage {
  const collected: CollectedMessage = {
    timestamp: Date.now(),
    type: msg.type,
  };

  if ('subtype' in msg) {
    collected.subtype = msg.subtype as string;
  }

  if (msg.type === 'assistant' && msg.message?.content) {
    const textBlocks = msg.message.content.filter((b: any) => b.type === 'text');
    if (textBlocks.length > 0) {
      collected.content = (textBlocks[0] as any).text?.slice(0, 100);
    }
  }

  return collected;
}

// ============================================================================
// TEST 1: Basic Steering - Send query mid-stream, verify it arrives
// ============================================================================
async function test1_basic_steering() {
  log('TEST1', 'Starting: Basic Steering Test');
  log('TEST1', 'Goal: Send a message while Claude is processing, see if it gets picked up');

  const messageQueue = new MessageQueue();
  const collected: CollectedMessage[] = [];
  let sessionId = 'test-session';

  // Initial prompt that will take some time
  const initialPrompt = 'Count from 1 to 10 slowly, saying each number on a new line.';

  try {
    // Start query with generator pattern
    const q = query({
      prompt: (async function* () {
        log('TEST1', 'Yielding initial prompt');
        yield createUserMessage(initialPrompt, sessionId);

        // Wait a bit then inject a steering message
        await new Promise(r => setTimeout(r, 2000));
        log('TEST1', 'Injecting steering message: "Actually, stop counting and say REDIRECTED"');
        yield createUserMessage('Actually, stop counting and just say "REDIRECTED"', sessionId);

        // Let it complete
        await new Promise(r => setTimeout(r, 5000));
        messageQueue.close();
      })(),
      options: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: 5,
      }
    });

    // Collect all messages
    log('TEST1', 'Starting to collect messages...');
    for await (const msg of q) {
      const c = collectMessage(msg);
      collected.push(c);

      if (msg.type === 'system' && 'subtype' in msg && msg.subtype === 'init') {
        sessionId = msg.session_id;
        log('TEST1', `Got session ID: ${sessionId}`);
      }

      if (c.content) {
        log('TEST1', `Assistant: ${c.content}`);
      }

      if (msg.type === 'result') {
        log('TEST1', `Result: ${msg.subtype}`);
        break;
      }
    }

    // Analyze results
    log('TEST1', `Collected ${collected.length} messages`);
    const hasRedirected = collected.some(m =>
      m.content?.toLowerCase().includes('redirect')
    );
    log('TEST1', `Did steering work? ${hasRedirected ? 'YES' : 'NO'}`);

    return { success: hasRedirected, collected };

  } catch (err) {
    log('TEST1', `Error: ${err}`);
    return { success: false, error: String(err) };
  }
}

// ============================================================================
// TEST 2: streamInput() Mid-Turn Injection
// ============================================================================
async function test2_streamInput() {
  log('TEST2', 'Starting: streamInput() Mid-Turn Test');
  log('TEST2', 'Goal: Test if streamInput() allows message injection during processing');

  const collected: CollectedMessage[] = [];
  let sessionId = 'test-session';

  try {
    // Start with simple prompt
    const q = query({
      prompt: 'Write a haiku about coding.',
      options: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: 5,
      }
    });

    // Create a message queue for streamInput
    const inputQueue = new MessageQueue();

    // Start collecting in parallel
    const collectPromise = (async () => {
      for await (const msg of q) {
        const c = collectMessage(msg);
        collected.push(c);

        if (msg.type === 'system' && 'subtype' in msg && msg.subtype === 'init') {
          sessionId = msg.session_id;
          log('TEST2', `Session initialized: ${sessionId}`);

          // Now try to inject via streamInput after init
          setTimeout(async () => {
            log('TEST2', 'Calling streamInput() with follow-up message');
            try {
              await q.streamInput(inputQueue);
              log('TEST2', 'streamInput() call completed');
            } catch (e) {
              log('TEST2', `streamInput() error: ${e}`);
            }
          }, 500);

          // Queue a message
          setTimeout(() => {
            log('TEST2', 'Pushing message to input queue');
            inputQueue.push(createUserMessage('Now write one about debugging.', sessionId));
          }, 1000);
        }

        if (c.content) {
          log('TEST2', `Assistant: ${c.content}`);
        }

        if (msg.type === 'result') {
          log('TEST2', `Result: ${msg.subtype}`);
          inputQueue.close();
          break;
        }
      }
    })();

    await collectPromise;

    log('TEST2', `Collected ${collected.length} messages`);
    const assistantMessages = collected.filter(m => m.content);
    log('TEST2', `Got ${assistantMessages.length} assistant responses`);

    return { success: assistantMessages.length > 1, collected };

  } catch (err) {
    log('TEST2', `Error: ${err}`);
    return { success: false, error: String(err) };
  }
}

// ============================================================================
// TEST 3: Tool Use Interleaving
// ============================================================================
async function test3_tool_interleaving() {
  log('TEST3', 'Starting: Tool Use Interleaving Test');
  log('TEST3', 'Goal: See if messages are polled between tool calls');

  const collected: CollectedMessage[] = [];
  let sessionId = 'test-session';
  let toolUseCount = 0;

  try {
    // Prompt that will use multiple tools
    const q = query({
      prompt: (async function* () {
        yield createUserMessage(
          'First, list files in the current directory. Then read the package.json file. Then list files again.',
          sessionId
        );

        // After 3 seconds, inject a redirect
        await new Promise(r => setTimeout(r, 3000));
        log('TEST3', 'Injecting redirect: "Stop what you are doing. Just say INTERRUPTED."');
        yield createUserMessage('URGENT: Stop what you are doing immediately. Just say "INTERRUPTED".', sessionId);

        // Let it complete
        await new Promise(r => setTimeout(r, 10000));
      })(),
      options: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: 10,
        cwd: '/Users/mini/claude-assistant',
      }
    });

    for await (const msg of q) {
      const c = collectMessage(msg);
      collected.push(c);

      if (msg.type === 'system' && 'subtype' in msg && msg.subtype === 'init') {
        sessionId = msg.session_id;
        log('TEST3', `Session: ${sessionId}`);
      }

      if (msg.type === 'tool_progress') {
        toolUseCount++;
        log('TEST3', `Tool progress #${toolUseCount}: ${msg.tool_name}`);
      }

      if (c.content) {
        log('TEST3', `Assistant: ${c.content}`);
      }

      if (msg.type === 'result') {
        log('TEST3', `Result: ${msg.subtype}`);
        break;
      }
    }

    log('TEST3', `Tool uses detected: ${toolUseCount}`);
    const wasInterrupted = collected.some(m =>
      m.content?.toLowerCase().includes('interrupt')
    );
    log('TEST3', `Was interrupted mid-tool-chain? ${wasInterrupted ? 'YES' : 'NO'}`);

    return { success: wasInterrupted, toolUseCount, collected };

  } catch (err) {
    log('TEST3', `Error: ${err}`);
    return { success: false, error: String(err) };
  }
}

// ============================================================================
// TEST 4: Queue Depth - Multiple messages while busy
// ============================================================================
async function test4_queue_depth() {
  log('TEST4', 'Starting: Queue Depth Test');
  log('TEST4', 'Goal: Queue multiple messages and see how they are processed');

  const collected: CollectedMessage[] = [];
  let sessionId = 'test-session';
  const queuedMessages = [
    'Message A: Say "A RECEIVED"',
    'Message B: Say "B RECEIVED"',
    'Message C: Say "C RECEIVED"',
  ];

  try {
    let messageIndex = 0;

    const q = query({
      prompt: (async function* () {
        yield createUserMessage('Say "STARTING" and wait.', sessionId);

        // Queue 3 messages in rapid succession after 2s
        await new Promise(r => setTimeout(r, 2000));
        for (const msg of queuedMessages) {
          log('TEST4', `Queueing: ${msg.slice(0, 30)}...`);
          yield createUserMessage(msg, sessionId);
          await new Promise(r => setTimeout(r, 100)); // Small delay between
        }

        // Wait for processing
        await new Promise(r => setTimeout(r, 15000));
      })(),
      options: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: 10,
      }
    });

    for await (const msg of q) {
      const c = collectMessage(msg);
      collected.push(c);

      if (msg.type === 'system' && 'subtype' in msg && msg.subtype === 'init') {
        sessionId = msg.session_id;
      }

      if (c.content) {
        log('TEST4', `Assistant: ${c.content}`);
        if (c.content.includes('RECEIVED')) {
          messageIndex++;
        }
      }

      if (msg.type === 'result') {
        log('TEST4', `Result: ${msg.subtype}`);
        break;
      }
    }

    const receivedA = collected.some(m => m.content?.includes('A RECEIVED'));
    const receivedB = collected.some(m => m.content?.includes('B RECEIVED'));
    const receivedC = collected.some(m => m.content?.includes('C RECEIVED'));

    log('TEST4', `Results: A=${receivedA}, B=${receivedB}, C=${receivedC}`);

    return {
      success: receivedA || receivedB || receivedC,
      received: { A: receivedA, B: receivedB, C: receivedC },
      collected
    };

  } catch (err) {
    log('TEST4', `Error: ${err}`);
    return { success: false, error: String(err) };
  }
}

// ============================================================================
// TEST 5: Interrupt Method
// ============================================================================
async function test5_interrupt() {
  log('TEST5', 'Starting: Interrupt Method Test');
  log('TEST5', 'Goal: Test if query.interrupt() stops processing mid-turn');

  const collected: CollectedMessage[] = [];

  try {
    const q = query({
      prompt: 'Count from 1 to 100, saying each number.',
      options: {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: 5,
      }
    });

    // Interrupt after 2 seconds
    setTimeout(async () => {
      log('TEST5', 'Calling interrupt()');
      try {
        await q.interrupt();
        log('TEST5', 'interrupt() completed');
      } catch (e) {
        log('TEST5', `interrupt() error: ${e}`);
      }
    }, 2000);

    for await (const msg of q) {
      const c = collectMessage(msg);
      collected.push(c);

      if (c.content) {
        log('TEST5', `Assistant: ${c.content}`);
      }

      if (msg.type === 'result') {
        log('TEST5', `Result: ${msg.subtype}`);
        break;
      }
    }

    // Check if we stopped early (didn't reach 100)
    const lastContent = collected.filter(m => m.content).pop()?.content || '';
    const stoppedEarly = !lastContent.includes('100');
    log('TEST5', `Stopped early? ${stoppedEarly}`);

    return { success: stoppedEarly, collected };

  } catch (err) {
    log('TEST5', `Error: ${err}`);
    return { success: false, error: String(err) };
  }
}

// ============================================================================
// Main runner
// ============================================================================
async function main() {
  const args = process.argv.slice(2);
  const testArg = args.find(a => a === '--test');
  const testNum = testArg ? args[args.indexOf(testArg) + 1] : null;

  const tests: Record<string, () => Promise<any>> = {
    '1': test1_basic_steering,
    '2': test2_streamInput,
    '3': test3_tool_interleaving,
    '4': test4_queue_depth,
    '5': test5_interrupt,
  };

  console.log('========================================');
  console.log('TS SDK Steering Tests');
  console.log('========================================\n');

  if (testNum && tests[testNum]) {
    log('MAIN', `Running test ${testNum} only`);
    const result = await tests[testNum]();
    console.log('\nResult:', JSON.stringify(result, null, 2));
  } else {
    log('MAIN', 'Running all tests...');
    const results: Record<string, any> = {};

    for (const [num, test] of Object.entries(tests)) {
      console.log(`\n${'='.repeat(60)}`);
      results[`test${num}`] = await test();
      console.log(`${'='.repeat(60)}\n`);

      // Brief pause between tests
      await new Promise(r => setTimeout(r, 1000));
    }

    console.log('\n========================================');
    console.log('SUMMARY');
    console.log('========================================');
    for (const [name, result] of Object.entries(results)) {
      console.log(`${name}: ${result.success ? 'PASS' : 'FAIL'}`);
    }
  }
}

main().catch(console.error);
