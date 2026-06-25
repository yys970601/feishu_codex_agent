import { isAllowedMcpServer, shouldAutoApproveMcpServer } from "../capability_profiles/registry.mjs";

export function isAllowedMcpServerRequest(params, config) {
  return isAllowedMcpServer(params?.serverName, config);
}

export function isAutoApprovedMcpToolCall(params, config) {
  if (params?._meta?.codex_approval_kind !== "mcp_tool_call") {
    return false;
  }
  return shouldAutoApproveMcpServer(params?.serverName, config);
}
