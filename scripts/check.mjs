try {
  const { run } = await import("./check-runner.mjs");
  process.exitCode = run();
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
  process.exitCode = 2;
}
console.log(JSON.stringify({ result: ["pass", "fail", "error"][process.exitCode] }));
