#!/usr/bin/env node

import './utils/stdioHygiene.js';

// H-20: Load .env from CWD (override: false — environment variables take precedence).
import 'dotenv/config';

import * as fs from 'fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { isMainModule } from '@nullius/shared';

import { getTools, handleToolCall } from './tools/index.js';
import type { ToolExposureMode } from './tools/index.js';
import { logConfigSummary } from './config.js';
import { ensureDir, getDataDir, getDownloadsDir } from './data/dataDir.js';
import { cleanupOldPdgArtifacts } from '@nullius/pdg-mcp/tooling';
import { SERVER_INSTRUCTIONS } from './serverInstructions.js';

// Tool exposure mode: 'standard' or 'full'
function parseToolMode(): ToolExposureMode {
  const raw = process.env.HEP_TOOL_MODE;
  if (raw === undefined) return 'standard';
  const v = raw.trim().toLowerCase();
  if (v === '') return 'standard';
  if (v === 'standard') return 'standard';
  if (v === 'full') return 'full';
  throw new Error(`[hep-mcp] Invalid HEP_TOOL_MODE: ${raw} (expected 'standard' or 'full')`);
}

const TOOL_MODE: ToolExposureMode = parseToolMode();

// ─────────────────────────────────────────────────────────────────────────────
// Environment Validation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validate environment configuration on startup
 */
function validateEnvironment(): void {
  const errors: string[] = [];

  // Validate data dir only when it already exists; do not materialize provider-owned
  // directories during server startup for workflows that never write provider data.
  try {
    const dataDir = getDataDir();
    if (fs.existsSync(dataDir)) {
      ensureDir(dataDir);
      fs.accessSync(dataDir, fs.constants.W_OK);
    }
  } catch (err) {
    errors.push(`HEP_DATA_DIR not writable: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Validate downloads dir only when it already exists; real downloads create it on demand.
  try {
    const downloadsDir = getDownloadsDir();
    if (fs.existsSync(downloadsDir)) {
      ensureDir(downloadsDir);
      fs.accessSync(downloadsDir, fs.constants.W_OK);
    }
  } catch (err) {
    errors.push(`Downloads dir not writable: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (errors.length > 0) {
    throw new Error(`[hep-mcp] Startup validation failed:\n- ${errors.join('\n- ')}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP Server
// ─────────────────────────────────────────────────────────────────────────────

const server = new Server(
  {
    name: 'hep-mcp',
    version: '0.7.1',
  },
  {
    capabilities: {
      tools: {},
    },
    instructions: SERVER_INSTRUCTIONS,
    enforceStrictCapabilities: true,
  }
);

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: getTools(TOOL_MODE) };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const progressToken = request.params?._meta?.progressToken;
  return handleToolCall(request.params.name, request.params.arguments ?? {}, TOOL_MODE, {
    requestId: extra.requestId,
    progressToken,
    sendNotification: extra.sendNotification,
    createMessage: server.getClientCapabilities()?.sampling
      ? params => {
        // The source download may have outlived the connection or its negotiated capabilities.
        if (!server.transport || !server.getClientCapabilities()?.sampling || extra.signal.aborted) {
          throw new Error('Sampling unavailable for this request');
        }
        return server.createMessage(params, { relatedRequestId: extra.requestId, signal: extra.signal });
      }
      : undefined,
  });
});

// Start server
async function main() {
  // Validate environment on startup
  validateEnvironment();

  try {
    const cleaned = cleanupOldPdgArtifacts();
    if (cleaned.deleted_files > 0) {
      console.error(`[hep-mcp] Cleaned up ${cleaned.deleted_files} old PDG artifact files`);
    }
  } catch {
    // ignore PDG cleanup errors
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logConfigSummary();
  console.error('[hep-mcp] Server started');
}

if (isMainModule(import.meta.url)) {
  main().catch(console.error);
}
