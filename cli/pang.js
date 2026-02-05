#!/usr/bin/env node

const fs = require('fs').promises;

async function showStatus() {
  try {
    const errorLog = await fs.readFile('/Users/mini/claude-assistant/error.log', 'utf-8');
    const lines = errorLog.split('\n').filter(l => l.trim()).slice(-10);
    console.log('Recent errors:');
    lines.forEach(line => console.log(`  ${line}`));
  } catch (error) {
    console.log('No recent errors');
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log('Pang CLI - Interact with your AI assistant');
    console.log('\nUsage:');
    console.log('  pang status         Show assistant status');
    console.log('  pang logs           View recent logs');
    console.log('\nExamples:');
    console.log('  pang status');
    console.log('  pang logs');
    return;
  }

  if (args[0] === 'status' || args[0] === 'logs') {
    await showStatus();
    return;
  }

  console.log('Command not recognized. Use --help for usage info.');
}

main();
