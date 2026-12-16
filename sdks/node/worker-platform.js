// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { accessSync, constants, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function resolveWorkerPath() {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) {
    throw new Error('Embedded Agent requires a sandboxed worker on 64-bit Linux (x64 or arm64)');
  }
  const binary = fileURLToPath(new URL(`./worker/linux-${process.arch}/blora-agent-worker`, import.meta.url));
  try {
    if (!lstatSync(binary).isFile()) throw new Error('worker is not a regular file');
    accessSync(binary, constants.X_OK);
  } catch (cause) {
    throw new Error(`Embedded Agent worker is missing or not executable for linux-${process.arch}`, { cause });
  }
  return binary;
}
