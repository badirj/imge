#!/usr/bin/env node
import { serveProxy } from './proxy.js';
import { PRODUCT_NAME } from './config.js';
import { startPlayer } from './player.js';
import { clearSessions, setup, uninstall } from './setup.js';
import { attach, otlp } from './attach.js';

const [command, ...extra] = process.argv.slice(2);
if (command === 'mcp') await serveProxy(extra);
else if (command === 'setup') await setup(extra);
else if (command === 'uninstall') await uninstall(extra);
else if (command === 'clear') await clearSessions();
else if (command === 'attach') await attach(extra).catch(error => { console.error(`${PRODUCT_NAME} attach: ${(error as Error).message}`); process.exitCode = 1; });
else if (command === 'otlp') await otlp(extra);
else if (!command) await startPlayer();
else if (command === '--help' || command === '-h') console.log(`Usage: ${PRODUCT_NAME} [setup|uninstall|mcp|attach|otlp|clear]`);
else { console.error(`Usage: ${PRODUCT_NAME} [setup|uninstall|mcp|attach|otlp|clear]`); process.exitCode = 1; }
