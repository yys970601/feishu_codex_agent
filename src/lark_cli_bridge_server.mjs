import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.mjs";
import { describeBridgeCapabilities, executeLarkCliBridge } from "./lark_cli_bridge.mjs";

function resolveConfigPath(argv) {
  const index = argv.indexOf("--config");
  if (index >= 0 && argv[index + 1]) {
    return argv[index + 1];
  }
  throw new Error("Missing --config <path>");
}

function textResult(text, structuredContent) {
  return {
    content: [
      {
        type: "text",
        text
      }
    ],
    structuredContent
  };
}

function errorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      {
        type: "text",
        text: `Error: ${message}`
      }
    ],
    isError: true
  };
}

async function createServer(configPath) {
  const config = await loadConfig(configPath);
  if (!config.larkCliBridge.enabled) {
    throw new Error("larkCliBridge.enabled is false in the provided config.");
  }

  const server = new McpServer(
    {
      name: "lark_cli_bridge",
      version: "1.0.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.registerTool(
    "describe_lark_cli_bridge",
    {
      title: "Describe Lark CLI Bridge",
      description: "Return the bridge policy and runtime defaults for generic lark-cli access.",
      inputSchema: {}
    },
    async () => {
      try {
        const details = describeBridgeCapabilities(config.larkCliBridge);
        return textResult(JSON.stringify(details, null, 2), details);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "run_lark_cli",
    {
      title: "Run Lark CLI",
      description: "Execute a generic lark-cli command. Pass only argv tokens after the executable name. The bridge injects default --profile/--as only when absent. For concrete doc/wiki/sheet/base/slides URLs, try bot identity before requesting user OAuth; use user identity for personal user resources such as recent docs, drive listings, calendar, or mail.",
      inputSchema: {
        argv: z.array(z.string()).min(1),
        identity: z.enum(["auto", "user", "bot"]).optional(),
        timeoutMs: z.number().int().positive().optional()
      }
    },
    async ({ argv, identity, timeoutMs }) => {
      try {
        const result = await executeLarkCliBridge({ argv, identity, timeoutMs }, config.larkCliBridge);
        return textResult(result.text, {
          command: result.command,
          args: result.args,
          stdout: result.structuredContent ?? result.stdout,
          stderr: result.stderr || null
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  return server;
}

async function main() {
  const configPath = resolveConfigPath(process.argv);
  const server = await createServer(configPath);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

export { createServer };
