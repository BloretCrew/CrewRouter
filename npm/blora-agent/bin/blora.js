#!/usr/bin/env node

const { existsSync } = require("node:fs");
const { spawn } = require("node:child_process");
const path = require("node:path");

const CONNECT_HELP_FOOTER = `
CrewRouter connection:
  blora connect login [--server <url>] [--name <name>] [--model-only]
  blora connect status
  blora connect start
  blora connect stop
  blora connect logout
  blora connect pair --server <url> --code <code> [--name <name>]   (deprecated)

Single-package quickstart:
  npm install -g @bloret-crew/blora-agent
  blora daemon start --background
  blora connect login --server https://crew.example.com
  blora connect start --background
`;

const args = process.argv.slice(2);

function spawnManaged(command, commandArgs, extraEnv = {}, onSuccessExit = null) {
  const child = spawn(command, commandArgs, {
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, ...extraEnv },
  });
  child.on("error", (error) => {
    console.error(`Unable to start Blora: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    const exitCode = code ?? 1;
    if (exitCode === 0 && typeof onSuccessExit === "function") {
      onSuccessExit();
    }
    process.exit(exitCode);
  });
}

const binary = path.join(__dirname, "..", "bin", process.platform === "win32" ? "blora.exe" : "blora");

if (args[0] === "connect") {
  // The native binary owns `connect` whenever it is installed; the bundled
  // Node connector is only the fallback for binary-less installs.
  if (existsSync(binary)) {
    spawnManaged(binary, args);
  } else {
    const connectorEntry = path.join(__dirname, "..", "connector", "bin", "blora-connector.js");
    if (!existsSync(connectorEntry)) {
      console.error("Built-in connector runtime is missing. Reinstall @bloret-crew/blora-agent.");
      process.exit(1);
    }
    spawnManaged(process.execPath, [connectorEntry, ...args.slice(1)], {
      BLORA_CONNECT_COMMAND: "blora connect",
    });
  }
} else {
  const isTopLevelHelp = args.length === 1 && (args[0] === "--help" || args[0] === "-h" || args[0] === "help");

  if (!existsSync(binary)) {
    if (isTopLevelHelp) {
      process.stdout.write(
        "Blora native binary is not installed yet (run postinstall or reinstall @bloret-crew/blora-agent).\n"
          + CONNECT_HELP_FOOTER,
      );
      process.exit(0);
    }
    console.error("Blora binary is missing. Reinstall @bloret-crew/blora-agent.");
    process.exit(1);
  }

  spawnManaged(
    binary,
    args,
    {},
    isTopLevelHelp ? () => process.stdout.write(CONNECT_HELP_FOOTER) : null,
  );
}
