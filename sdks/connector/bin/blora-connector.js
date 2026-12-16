#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { runCli } from "@bloret-crew/blora-agent-sdk/connector-cli";

const code = await runCli(process.argv.slice(2));
process.exitCode = code;