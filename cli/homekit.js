#!/usr/bin/env node

const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

const LIGHTS = [
  'Downstairs Chandelier', 'AV Closet', 'Dining Room', 'Kitchen',
  'Jacobs Room', 'Upstairs Hallway', 'Upstairs Chandelier',
  'Downstairs Bathroom', 'Kristens Room', 'Front TV', 'Driveway',
  'Back Living Room', 'Front Walkway', 'Backyard Floodlights',
  'Basement', 'Master Bedroom', 'Master Bedroom Hall', 'Laundry Room', 'Bathroom'
];

async function controlLight(device, action) {
  const cmd = `shortcuts run "Control HomeKit" <<< '${device}\n${action}'`;
  try {
    const { stdout } = await execPromise(cmd);
    return stdout.trim();
  } catch (error) {
    throw new Error(`Failed to control ${device}: ${error.message}`);
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log('HomeKit CLI - Control your smart home devices');
    console.log('\nUsage:');
    console.log('  homekit <device> <action>');
    console.log('  homekit list');
    console.log('  homekit all <action>');
    console.log('\nActions: on, off, toggle');
    console.log('\nExamples:');
    console.log('  homekit "Kitchen" on');
    console.log('  homekit "Upstairs Hallway" toggle');
    console.log('  homekit all off');
    console.log('  homekit list');
    return;
  }

  if (args[0] === 'list') {
    console.log('Available devices:');
    LIGHTS.forEach(light => console.log(`  - ${light}`));
    return;
  }

  if (args[0] === 'all') {
    const action = args[1];
    if (!['on', 'off', 'toggle'].includes(action)) {
      console.error('Invalid action. Use: on, off, or toggle');
      process.exit(1);
    }
    console.log(`Turning all lights ${action}...`);
    for (const light of LIGHTS) {
      try {
        await controlLight(light, action);
        console.log(`✓ ${light}`);
      } catch (error) {
        console.error(`✗ ${light}: ${error.message}`);
      }
    }
    return;
  }

  const device = args[0];
  const action = args[1];

  if (!action || !['on', 'off', 'toggle'].includes(action)) {
    console.error('Invalid action. Use: on, off, or toggle');
    process.exit(1);
  }

  try {
    await controlLight(device, action);
    console.log(`✓ ${device} ${action}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

main();
