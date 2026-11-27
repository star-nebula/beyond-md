#!/usr/bin/env node
// organize-imports-ignore
import './runtime/preflight.js';
import { parseAsync } from './transports/entry.js';

await parseAsync(process.argv);
