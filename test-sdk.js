// Quick test to verify CAU SDK works
const { exec } = require('child_process');

console.log('Testing CAU SDK...');

exec('cau --help', (error, stdout, stderr) => {
  if (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
  if (stderr) {
    console.error('Stderr:', stderr);
  }
  console.log('Success! CAU SDK is working:');
  console.log(stdout);
});
