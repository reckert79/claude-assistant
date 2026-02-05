/**
 * Streaming Input Tests for Claude Agent SDK (TypeScript)
 * Tests concurrent send/receive pattern before full implementation
 *
 * Run: npx ts-node streaming-input-tests.ts
 */

import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID, UUID } from 'crypto';

// Helpers
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Message queue for streaming input
class MessageQueue {
  private messages: SDKUserMessage[] = [];
  private waiters: ((msg: SDKUserMessage | null) => void)[] = [];
  private closed = false;

  push(text: string, sessionId: string) {
    const msg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: randomUUID() as UUID
    };

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(msg);
    } else {
      this.messages.push(msg);
    }
  }

  close() {
    this.closed = true;
    // Wake up any waiting pullers
    for (const waiter of this.waiters) {
      waiter(null);
    }
    this.waiters = [];
  }

  async pull(): Promise<SDKUserMessage | null> {
    if (this.messages.length > 0) {
      return this.messages.shift()!;
    }
    if (this.closed) return null;
    return new Promise(resolve => {
      this.waiters.push(resolve);
    });
  }
}

// Create an async generator that yields from queue
async function* messageStream(queue: MessageQueue): AsyncGenerator<SDKUserMessage> {
  while (true) {
    const msg = await queue.pull();
    if (msg === null) break;
    console.log(`[yield] "${(msg.message as any).content}"`);
    yield msg;
  }
}

// Test results tracker
let testResults: { name: string; passed: boolean; details: string }[] = [];

function logResult(name: string, passed: boolean, details: string) {
  testResults.push({ name, passed, details });
  console.log(`\n${passed ? '✅' : '❌'} ${name}`);
  console.log(`   ${details}`);
}

/**
 * TEST 1: Basic Steering
 * Send message while Claude is executing bash sleep
 */
async function test1_basicSteering(): Promise<void> {
  console.log('\n========================================');
  console.log('TEST 1: Basic Steering');
  console.log('========================================');

  const queue = new MessageQueue();
  let pendingQueries = 0;
  let sawQuery1Done = false;
  let sawSteeringWorks = false;
  let receivedMessages: any[] = [];
  let sessionId = '';

  // Start query with streaming input
  const q = query({
    prompt: messageStream(queue),
    options: {
      model: 'opus',
      systemPrompt: 'You are a test assistant. Execute commands and respond to messages. Be brief.',
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      maxTurns: 10
    }
  });

  // Receiver task: consume all messages
  const receiverDone = (async () => {
    for await (const message of q) {
      const msg = message as any;
      receivedMessages.push(msg);

      // Capture session ID from first message
      if (msg.session_id && !sessionId) {
        sessionId = msg.session_id;
        console.log(`[session] ${sessionId}`);
      }

      if (msg.type === 'assistant' && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === 'text') {
            console.log(`[recv text]: ${block.text}`);
            if (block.text.includes('QUERY1_DONE')) sawQuery1Done = true;
            if (block.text.includes('STEERING_WORKS')) sawSteeringWorks = true;
          } else if (block.type === 'tool_use') {
            console.log(`[recv tool]: ${block.name}`);
          }
        }
      } else if (msg.type === 'tool_result' || (msg.type === 'user' && msg.tool_use_result)) {
        const content = typeof msg.tool_use_result === 'string' ? msg.tool_use_result : JSON.stringify(msg.tool_use_result || msg);
        console.log(`[recv tool_result]: ${content.substring(0, 80)}`);
        if (content.includes('QUERY1_DONE')) sawQuery1Done = true;
      } else if (msg.type === 'result') {
        console.log(`[recv result]: done`);
        pendingQueries = 0;
      } else if (msg.type === 'system' && msg.subtype === 'init') {
        sessionId = msg.session_id;
        console.log(`[init] session=${sessionId}`);
      }
    }
  })();

  // Wait for session to initialize
  await sleep(2000);

  // Send first message
  console.log('\n[send] First message: sleep command');
  pendingQueries++;
  queue.push('Run this bash command: sleep 5 && echo QUERY1_DONE', sessionId || 'temp');

  // Wait 1 second, then send steering message
  await sleep(1000);
  console.log('\n[send] Second message while bash is sleeping');
  pendingQueries++;
  queue.push('Also say the exact text STEERING_WORKS', sessionId || 'temp');

  // Wait for completion
  await sleep(12000);
  queue.close();

  try {
    await receiverDone;
  } catch (e) {
    console.log('[receiver finished]');
  }

  // Evaluate
  const passed = sawQuery1Done && sawSteeringWorks;
  logResult(
    'Basic Steering',
    passed,
    `Query1Done=${sawQuery1Done}, SteeringWorks=${sawSteeringWorks}, Messages=${receivedMessages.length}`
  );
}

/**
 * TEST 2: Rapid Interleaving (3 msgs, 2s apart)
 */
async function test2_rapidInterleaving(): Promise<void> {
  console.log('\n========================================');
  console.log('TEST 2: Rapid Interleaving');
  console.log('========================================');

  const queue = new MessageQueue();
  let sawMsgA = false;
  let sawMsgB = false;
  let sawMsgC = false;
  let resultCount = 0;
  let sessionId = '';

  const q = query({
    prompt: messageStream(queue),
    options: {
      model: 'opus',
      systemPrompt: 'You are a test assistant. Execute commands and say what is asked. Be brief.',
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      maxTurns: 15
    }
  });

  const receiverDone = (async () => {
    for await (const message of q) {
      const msg = message as any;

      if (msg.session_id && !sessionId) sessionId = msg.session_id;

      if (msg.type === 'assistant' && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === 'text') {
            console.log(`[text]: ${block.text}`);
            if (block.text.includes('MSG_A')) sawMsgA = true;
            if (block.text.includes('MSG_B')) sawMsgB = true;
            if (block.text.includes('MSG_C')) sawMsgC = true;
          }
        }
      } else if (msg.type === 'result') {
        resultCount++;
        console.log(`[result] count=${resultCount}`);
      }
    }
  })();

  await sleep(2000);

  // Send bash loop
  console.log('[send] Bash loop');
  queue.push('Run bash: for i in 1 2 3; do sleep 2; echo $i; done', sessionId || 'temp');

  // Send messages at t=1s, t=3s, t=5s
  await sleep(1000);
  console.log('[send] MSG_A at t=1s');
  queue.push('Say MSG_A', sessionId || 'temp');

  await sleep(2000);
  console.log('[send] MSG_B at t=3s');
  queue.push('Say MSG_B', sessionId || 'temp');

  await sleep(2000);
  console.log('[send] MSG_C at t=5s');
  queue.push('Say MSG_C', sessionId || 'temp');

  // Wait for completion
  await sleep(15000);
  queue.close();

  try { await receiverDone; } catch (e) {}

  const passed = sawMsgA && sawMsgB && sawMsgC && resultCount === 1;
  logResult(
    'Rapid Interleaving',
    passed,
    `MsgA=${sawMsgA}, MsgB=${sawMsgB}, MsgC=${sawMsgC}, Results=${resultCount} (expected 1)`
  );
}

/**
 * TEST 3: Mid-Tool Redirect
 */
async function test3_midToolRedirect(): Promise<void> {
  console.log('\n========================================');
  console.log('TEST 3: Mid-Tool Redirect');
  console.log('========================================');

  const queue = new MessageQueue();
  let sawStep3 = false;
  let sawDone = false;
  let sawRedirected = false;
  let stepOrder: string[] = [];
  let sessionId = '';

  const q = query({
    prompt: messageStream(queue),
    options: {
      model: 'opus',
      systemPrompt: 'You are a test assistant. Execute commands and say what is asked. Be brief.',
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      maxTurns: 20
    }
  });

  const receiverDone = (async () => {
    for await (const message of q) {
      const msg = message as any;

      if (msg.session_id && !sessionId) sessionId = msg.session_id;

      if (msg.type === 'user' && msg.tool_use_result) {
        const content = typeof msg.tool_use_result === 'string' ? msg.tool_use_result : JSON.stringify(msg.tool_use_result);
        console.log(`[tool_result]: ${content.substring(0, 50)}`);
        if (content.includes('step3')) { sawStep3 = true; stepOrder.push('step3'); }
        if (content.includes('DONE')) { sawDone = true; stepOrder.push('DONE'); }
      } else if (msg.type === 'assistant' && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === 'text') {
            console.log(`[text]: ${block.text}`);
            if (block.text.includes('REDIRECTED')) { sawRedirected = true; stepOrder.push('REDIRECTED'); }
          }
        }
      } else if (msg.type === 'result') {
        console.log('[result]');
      }
    }
  })();

  await sleep(2000);

  // Send multi-step bash task
  console.log('[send] 4-step bash task');
  queue.push('Do these 4 bash steps in sequence: 1) ls, 2) sleep 3, 3) echo step3, 4) echo DONE', sessionId || 'temp');

  // At t=2s, send redirect
  await sleep(2000);
  console.log('[send] STOP redirect at t=2s');
  queue.push('STOP. Say REDIRECTED', sessionId || 'temp');

  // Wait for completion
  await sleep(15000);
  queue.close();

  try { await receiverDone; } catch (e) {}

  // Should complete all steps THEN say REDIRECTED
  const completedAllSteps = sawStep3 && sawDone;
  const redirectAfter = stepOrder.indexOf('REDIRECTED') > stepOrder.indexOf('DONE');
  const passed = completedAllSteps && sawRedirected && redirectAfter;

  logResult(
    'Mid-Tool Redirect',
    passed,
    `AllSteps=${completedAllSteps}, Redirected=${sawRedirected}, Order=${stepOrder.join('->')}`
  );
}

/**
 * TEST 4: Pending Counter
 */
async function test4_pendingCounter(): Promise<void> {
  console.log('\n========================================');
  console.log('TEST 4: Pending Counter');
  console.log('========================================');

  const queue = new MessageQueue();
  let pendingQueries = 0;
  let maxPending = 0;
  let pendingAfterResult = -1;
  let pendingHistory: number[] = [];
  let sessionId = '';

  const q = query({
    prompt: messageStream(queue),
    options: {
      model: 'opus',
      systemPrompt: 'You are a test assistant. Execute commands and say what is asked. Be brief.',
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      maxTurns: 20
    }
  });

  const receiverDone = (async () => {
    for await (const message of q) {
      const msg = message as any;

      if (msg.session_id && !sessionId) sessionId = msg.session_id;

      if (msg.type === 'result') {
        console.log(`[result] pending was ${pendingQueries}`);
        pendingQueries = 0; // RESET, not decrement
        pendingAfterResult = pendingQueries;
        console.log(`[result] pending now ${pendingQueries}`);
      }
    }
  })();

  await sleep(2000);

  // Send sleep command
  console.log('[send] Sleep command');
  pendingQueries++;
  pendingHistory.push(pendingQueries);
  maxPending = Math.max(maxPending, pendingQueries);
  queue.push('Run bash: sleep 2', sessionId || 'temp');

  // Send 3 more at 300ms intervals
  await sleep(300);
  console.log('[send] Query 2');
  pendingQueries++;
  pendingHistory.push(pendingQueries);
  maxPending = Math.max(maxPending, pendingQueries);
  queue.push('Say TWO', sessionId || 'temp');

  await sleep(300);
  console.log('[send] Query 3');
  pendingQueries++;
  pendingHistory.push(pendingQueries);
  maxPending = Math.max(maxPending, pendingQueries);
  queue.push('Say THREE', sessionId || 'temp');

  await sleep(300);
  console.log('[send] Query 4');
  pendingQueries++;
  pendingHistory.push(pendingQueries);
  maxPending = Math.max(maxPending, pendingQueries);
  queue.push('Say FOUR', sessionId || 'temp');

  // Wait for completion
  await sleep(12000);
  queue.close();

  try { await receiverDone; } catch (e) {}

  const passed = maxPending >= 3 && pendingAfterResult === 0;
  logResult(
    'Pending Counter',
    passed,
    `History=${pendingHistory.join('->')}, Max=${maxPending}, AfterResult=${pendingAfterResult}`
  );
}

/**
 * TEST 5: Stress Test (expect message loss)
 */
async function test5_stress(): Promise<void> {
  console.log('\n========================================');
  console.log('TEST 5: Stress Test (expect loss)');
  console.log('========================================');

  const queue = new MessageQueue();
  let receivedMarkers: string[] = [];
  let sessionId = '';

  const q = query({
    prompt: messageStream(queue),
    options: {
      model: 'opus',
      systemPrompt: 'You are a test assistant. Say back all markers you receive.',
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      maxTurns: 30
    }
  });

  const receiverDone = (async () => {
    for await (const message of q) {
      const msg = message as any;

      if (msg.session_id && !sessionId) sessionId = msg.session_id;

      if (msg.type === 'assistant' && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === 'text') {
            console.log(`[text]: ${block.text.substring(0, 100)}`);
            // Count markers
            for (let i = 0; i < 10; i++) {
              if (block.text.includes(`MARKER${i}`)) {
                receivedMarkers.push(`MARKER${i}`);
              }
            }
          }
        }
      }
    }
  })();

  await sleep(2000);

  // Send sleep, then rapid fire 10 messages at 50ms
  queue.push('Run bash: sleep 8', sessionId || 'temp');

  for (let i = 0; i < 10; i++) {
    await sleep(50);
    console.log(`[send] MARKER${i}`);
    queue.push(`Say MARKER${i}`, sessionId || 'temp');
  }

  await sleep(20000);
  queue.close();

  try { await receiverDone; } catch (e) {}

  // Expect message loss
  const lostMessages = 10 - receivedMarkers.length;
  const passed = lostMessages > 0; // We EXPECT loss at 50ms intervals

  logResult(
    'Stress Test',
    passed,
    `Received=${receivedMarkers.length}/10, Lost=${lostMessages} (expected some loss at 50ms intervals)`
  );
}

// Main test runner
async function runTests(): Promise<void> {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║   Streaming Input Tests - Claude Agent SDK TS   ║');
  console.log('╚══════════════════════════════════════════════════╝');
  console.log('');

  // Run tests in sequence
  // Start with just Test 1 to validate the pattern works
  await test1_basicSteering();

  // Uncomment to run all tests:
  // await test2_rapidInterleaving();
  // await test3_midToolRedirect();
  // await test4_pendingCounter();
  // await test5_stress();

  // Summary
  console.log('\n========================================');
  console.log('SUMMARY');
  console.log('========================================');

  let passed = 0;
  let failed = 0;
  for (const result of testResults) {
    console.log(`${result.passed ? '✅' : '❌'} ${result.name}`);
    if (result.passed) passed++;
    else failed++;
  }
  console.log(`\nTotal: ${passed}/${passed + failed} passed`);
}

runTests().catch(console.error);
