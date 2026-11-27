#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/** Entry point: `node dist/cli.js <start|setup|run|admin|healthcheck>`. The commands live in src/cli/. */
import { main } from './cli/main.js';

process.exitCode = await main(process.argv.slice(2), process.env);
