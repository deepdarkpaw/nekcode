/** Load the MCP command and runtime only when the command runs. */
export const loadMcpCommand = () => import("./cli.ts");
