import { describe, expect, it } from "vitest";
import * as cli from "@pm-platform/cli";
import * as mcpHost from "@pm-platform/mcp-host";
import * as localWorkspaces from "@pm-platform/local-workspaces";
import * as pluginSettings from "@pm-platform/plugin-settings";
import * as localService from "@pm-platform/local-service";

describe("public host development capabilities", () => {
  it("exports MCP transport, tool catalogue and project resolution", () => {
    expect(mcpHost.runMcpHostCli).toBeTypeOf("function");
    expect(mcpHost.createMcpHostProxy).toBeTypeOf("function");
    expect(mcpHost.callPmTool).toBeTypeOf("function");
    expect(mcpHost.checkAgentStatus).toBeTypeOf("function");
    expect(mcpHost.PM_MCP_TOOLS.length).toBeGreaterThan(0);
    expect(localWorkspaces.resolveProjectForDirectory).toBeTypeOf("function");
  });

  it("exports browser login, credential, agent and project settings", () => {
    expect(cli.runAuthLogin).toBeTypeOf("function");
    expect(pluginSettings.readSettingsView).toBeTypeOf("function");
    expect(pluginSettings.activateProfile).toBeTypeOf("function");
    expect(pluginSettings.addRosterAgent).toBeTypeOf("function");
    expect(pluginSettings.renameRosterAgent).toBeTypeOf("function");
    expect(pluginSettings.removeRosterAgent).toBeTypeOf("function");
    expect(pluginSettings.activateRosterAgent).toBeTypeOf("function");
    expect(pluginSettings.addProjectBinding).toBeTypeOf("function");
    expect(pluginSettings.useProjectBinding).toBeTypeOf("function");
    expect(pluginSettings.removeProjectBinding).toBeTypeOf("function");
  });

  it("exports Solo and managed local service lifecycles", () => {
    expect(cli.runSoloAction).toBeTypeOf("function");
    expect(cli.runServiceAction).toBeTypeOf("function");
    expect(localService.createLocalServiceController).toBeTypeOf("function");
    expect(localService.probeHealth).toBeTypeOf("function");
    expect(localService.probeReady).toBeTypeOf("function");
  });
});
