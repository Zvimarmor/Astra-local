/**
 * Import this FIRST in the MCP server. stdout carries the MCP protocol, and config.ts and
 * several tools log with console.log, which put plain text in the middle of the JSON stream.
 */
console.log = (...args: unknown[]) => console.error(...args);
export {};
