#!/usr/bin/env node
import { runCli, renderError, wantsJsonErrors } from "../src/cli.mjs";

const argv = process.argv.slice(2);
try {
  const exitCode = await runCli(argv);
  process.exitCode = exitCode;
} catch (error) {
  console.error(renderError(error, wantsJsonErrors(argv)));
  process.exitCode = 1;
}
