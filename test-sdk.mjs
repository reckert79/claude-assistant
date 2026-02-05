import { query } from '@anthropic-ai/claude-agent-sdk';

try {
  for await (const msg of query({
    prompt: 'say hi',
    options: {
      cwd: '/Users/mini/claude-assistant',
      permissionMode: 'bypassPermissions',
      maxTurns: 1
    }
  })) {
    console.log(JSON.stringify(msg).substring(0, 200));
  }
  console.log('DONE');
} catch (e) {
  console.log('ERROR:', e.message);
  console.log('FULL:', JSON.stringify(e, Object.getOwnPropertyNames(e)).substring(0, 500));
}
