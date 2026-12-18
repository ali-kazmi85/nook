// Preloaded into the AC-09 API server (`restartableApi.ts`, `--import`). Its stdin is a
// pipe from the test worker, which the OS closes when the worker dies, however it dies
// (SIGKILL included). Then the server shuts down as a host would stop it (SIGTERM), so
// it never outlives the test run.
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  process.kill(process.pid, 'SIGTERM');
}
process.stdin.on('end', stop);
process.stdin.on('close', stop);
process.stdin.resume();
