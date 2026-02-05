#!/usr/bin/env node

const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

async function sendSMS(number, message) {
  const cmd = `osascript -e 'tell application "Messages" to send "${message.replace(/"/g, '\\"')}" to buddy "${number}"'`;
  try {
    await execPromise(cmd);
    return true;
  } catch (error) {
    throw new Error(`Failed to send SMS: ${error.message}`);
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log('SMS CLI - Send text messages via iMessage');
    console.log('\nUsage:');
    console.log('  sms <number> <message>');
    console.log('\nExamples:');
    console.log('  sms +16175969496 "Hello from CLI"');
    console.log('  sms nick@example.com "Message to email"');
    return;
  }

  if (args.length < 2) {
    console.error('Error: Please provide both number and message');
    process.exit(1);
  }

  const number = args[0];
  const message = args.slice(1).join(' ');

  try {
    await sendSMS(number, message);
    console.log(`✓ Message sent to ${number}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

main();
