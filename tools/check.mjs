import { checkRuntime, minimumNode } from '../core/preflight.mjs';
import { safeCode } from '../core/errors.mjs';

try {
  console.log(JSON.stringify(await checkRuntime()));
} catch (error) {
  console.error(JSON.stringify({ code: safeCode(error), minimumNode }));
  process.exitCode = 1;
}
