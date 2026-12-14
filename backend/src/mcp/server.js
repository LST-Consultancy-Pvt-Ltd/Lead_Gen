#!/usr/bin/env node
/**
 * mcp/server.js — layer 04.
 *
 * The same tools the Teams bot uses, offered over the Model Context Protocol
 * so something other than the bot can use them: Claude Desktop, an IDE, a
 * different agent.
 *
 * Three things are worth knowing before changing this file.
 *
 * It is a separate process. Nothing here is mounted into the API, and the
 * Express app neither imports nor starts it. A broken MCP server cannot take
 * the bot down with it.
 *
 * It holds no permission rules of its own. The caller is resolved to a real
 * LeadForge user, and from then on toolsFor() and runTool() decide what is
 * offered and what is allowed — the same functions, not a copy. A sales
 * executive connecting over MCP sees exactly the tools, and exactly the rows,
 * they would see in Teams.
 *
 * stdout is the protocol. Anything written there that is not a protocol
 * message corrupts the stream, and winston's console transport writes to
 * stdout by default — so the very first thing this file does, before any
 * module that might log is loaded, is move logging to stderr.
 */

// ── stdout belongs to the protocol: move all logging to stderr first ────────
const winston = require('winston');
const logger = require('../utils/logger');
logger.clear();
logger.add(new winston.transports.Stream({
  stream: process.stderr,
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message, ...meta }) =>
      `${timestamp} [mcp/${level}] ${message} ${Object.keys(meta).length ? JSON.stringify(meta) : ''}`),
  ),
}));

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const config = require('../config');
const prisma = require('../utils/prisma');
const { toolsFor, runTool, unavailableFor } = require('../services/teams/tools');

const SERVER_NAME = 'leadforge';
const SERVER_VERSION = '1.0.0';

const die = (msg) => { process.stderr.write(`\n[mcp] ${msg}\n\n`); process.exit(1); };

/**
 * Who is calling. MCP's stdio transport has no session of its own, so the
 * identity is fixed when the process starts: one server, one user. That is a
 * deliberate limit — it means a connection can never be broader than the
 * person who launched it.
 */
async function resolveCaller() {
  const email = (process.env.MCP_USER_EMAIL || '').trim().toLowerCase();
  if (!email) die('MCP_USER_EMAIL is not set. It decides whose data this server can reach.');

  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    include: { organization: true },
  });

  if (!user) die(`No LeadForge user with the email ${email}. Nothing is exposed.`);
  if (user.isActive === false) die(`The LeadForge user ${email} is deactivated.`);
  return user;
}

async function main() {
  if (!config.mcp.enabled) {
    die('MCP_ENABLED is not "true". Set it to run this server — it is off by default.');
  }

  const user = await resolveCaller();
  const offered = toolsFor(user);

  logger.info('MCP server starting', {
    user: user.email,
    role: user.role,
    organization: user.organization?.name,
    tools: offered.map((t) => t.function.name),
    withheld: unavailableFor(user),
  });

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  // The tool list is built per role, so a client is never even told about
  // something it would be refused. tools.js already describes each one in
  // JSON Schema, which is exactly what MCP wants — no second schema to drift.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolsFor(user).map((t) => ({
      name: t.function.name,
      description: t.function.description,
      inputSchema: t.function.parameters,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    logger.info('MCP tool call', { user: user.email, tool: name, args });

    try {
      // runTool re-checks the permission predicate itself, so a client that
      // asks for a tool it was never listed still gets refused here.
      const result = await runTool(user, name, args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: Boolean(result && result.error),
      };
    } catch (err) {
      logger.error('MCP tool failed', { tool: name, err: err.message });
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: `${name} failed: ${err.message}` }) }],
        isError: true,
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info('MCP server ready on stdio');

  const shutdown = async () => {
    logger.info('MCP server shutting down');
    try { await prisma.$disconnect(); } catch { /* already gone */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`\n[mcp] failed to start: ${err.stack || err.message}\n\n`);
  process.exit(1);
});
