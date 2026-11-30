// @vitest-environment jsdom

// Project settings > MCP servers. Pins: listed servers render with their
// sign-in state, adding saves the whole list through api.updateProject, a bad
// name or URL is refused before any save, and remove drops just that row.

import { describe, it, expect, vi, afterEach } from "vitest";

const { listProjects, updateProject, ensureProject, mcpSignedIn, mcpSignIn, mcpSignOut, openExternal, showToast } = vi.hoisted(() => ({
  listProjects: vi.fn(),
  updateProject: vi.fn(),
  ensureProject: vi.fn(),
  mcpSignedIn: vi.fn(),
  mcpSignIn: vi.fn(),
  mcpSignOut: vi.fn(),
  openExternal: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("../src/shared/api.ts", () => ({
  api: {
    listProjects: (...a) => listProjects(...a),
    updateProject: (...a) => updateProject(...a),
    ensureProject: (...a) => ensureProject(...a),
    mcpSignedIn: (...a) => mcpSignedIn(...a),
    mcpSignIn: (...a) => mcpSignIn(...a),
    mcpSignOut: (...a) => mcpSignOut(...a),
    openExternal: (...a) => openExternal(...a),
  },
}));
vi.mock("../src/shared/toast.ts", () => ({ showToast }));
const { renderMcpServersRow, validMcpName, validMcpUrl, parseMcpTarget, mcpTargetText } = await import(
  "../src/views/sessions/project-dashboard/project-config/mcp-servers-row.ts"
);

const RODGE = { name: "rodge", url: "http://localhost:3000/mcp", command: "", args: [] };
const STUDIO = { name: "Roblox_Studio", url: "", command: "cmd.exe", args: ["/c", "%LOCALAPPDATA%\\Roblox\\mcp.bat"] };
const PROJECT = { id: "p1", path: "C:/proj/rodge", mcp_servers: [RODGE] };

afterEach(() => {
  for (const m of [listProjects, updateProject, ensureProject, mcpSignedIn, mcpSignIn, mcpSignOut, openExternal, showToast]) m.mockReset();
  document.body.innerHTML = "";
});

async function mount() {
  const root = document.createElement("div");
  root.id = "mcpServersControl";
  document.body.appendChild(root);
  await renderMcpServersRow("C:/proj/rodge");
  return root;
}

describe("mcp name and url rules", () => {
  it("mirror the daemon's check", () => {
    expect(validMcpName("rodge")).toBe(true);
    expect(validMcpName("cc_conductor")).toBe(false);
    expect(validMcpName("has space")).toBe(false);
    expect(validMcpUrl("http://localhost:3000/mcp")).toBe(true);
    expect(validMcpUrl("ftp://x/mcp")).toBe(false);
    expect(validMcpUrl("not a url")).toBe(false);
  });
});

describe("mcp target field", () => {
  it("reads an http url, or a command line with quoted paths kept whole", () => {
    expect(parseMcpTarget(" http://localhost:3000/mcp ")).toEqual({ url: "http://localhost:3000/mcp", command: "", args: [] });
    expect(parseMcpTarget("ftp://x/mcp")).toBeNull();
    expect(parseMcpTarget("")).toBeNull();
    expect(parseMcpTarget('cmd.exe /c "C:\\Program Files\\x\\mcp.bat"')).toEqual({
      url: "",
      command: "cmd.exe",
      args: ["/c", "C:\\Program Files\\x\\mcp.bat"],
    });
    expect(parseMcpTarget("cmd.exe /c %LOCALAPPDATA%\\Roblox\\mcp.bat")).toEqual({ url: "", command: "cmd.exe", args: STUDIO.args });
  });

  it("shows a stdio server as its command line and offers no sign-in", async () => {
    expect(mcpTargetText(STUDIO)).toBe("cmd.exe /c %LOCALAPPDATA%\\Roblox\\mcp.bat");
    listProjects.mockResolvedValue([{ ...PROJECT, mcp_servers: [STUDIO] }]);
    const root = await mount();
    expect(root.querySelector(".mcp-row .ps-btn")).toBeNull();
    expect(root.textContent).not.toContain("Signed in");
    expect(mcpSignedIn).not.toHaveBeenCalled();
  });

  it("adds a stdio server by saving command and args", async () => {
    listProjects.mockResolvedValue([{ ...PROJECT, mcp_servers: [] }]);
    const root = await mount();
    root.querySelector("#mcpNewName").value = STUDIO.name;
    root.querySelector("#mcpNewUrl").value = "cmd.exe /c %LOCALAPPDATA%\\Roblox\\mcp.bat";
    root.querySelector(".mcp-add .ps-btn").click();
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledWith("p1", { mcp_servers: [STUDIO] }));
  });
});

describe("Project settings > MCP servers", () => {
  it("shows Signed in for a stored sign-in and a Sign in button otherwise", async () => {
    listProjects.mockResolvedValue([PROJECT]);
    mcpSignedIn.mockResolvedValue({ [RODGE.url]: true });
    expect((await mount()).textContent).toContain("Signed in");
    document.body.innerHTML = "";
    mcpSignedIn.mockResolvedValue({ [RODGE.url]: false });
    expect((await mount()).querySelector(".mcp-row .ps-btn")?.textContent).toBe("Sign in");
  });

  it("adds a server by saving the whole list", async () => {
    listProjects.mockResolvedValue([{ ...PROJECT, mcp_servers: [] }]);
    const root = await mount();
    root.querySelector("#mcpNewName").value = "rodge";
    root.querySelector("#mcpNewUrl").value = RODGE.url;
    root.querySelector(".mcp-add .ps-btn").click();
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledWith("p1", { mcp_servers: [RODGE] }));
  });

  it("refuses a bad name or url without saving", async () => {
    listProjects.mockResolvedValue([{ ...PROJECT, mcp_servers: [] }]);
    const root = await mount();
    root.querySelector("#mcpNewName").value = "has space";
    root.querySelector("#mcpNewUrl").value = RODGE.url;
    root.querySelector(".mcp-add .ps-btn").click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(updateProject).not.toHaveBeenCalled();
  });

  it("asks before removing, then drops only that server and clears its sign-in", async () => {
    const other = { name: "other", url: "http://localhost:4000/mcp", command: "", args: [] };
    listProjects.mockResolvedValue([{ ...PROJECT, mcp_servers: [RODGE, other] }]);
    mcpSignedIn.mockResolvedValue({ [RODGE.url]: true });
    mcpSignOut.mockResolvedValue({ signed_out: [RODGE.url] });
    const root = await mount();
    root.querySelector(".mcp-row-remove").click();
    await vi.waitFor(() => expect(root.querySelector(".mcp-confirm-yes")).not.toBeNull());
    expect(updateProject).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Remove rodge?");
    root.querySelector(".mcp-confirm-yes").click();
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledWith("p1", { mcp_servers: [other] }));
    // Cleared after the save, so the daemon sees the URL unlisted.
    await vi.waitFor(() => expect(mcpSignOut).toHaveBeenCalledWith([RODGE.url]));
    expect(updateProject.mock.invocationCallOrder[0]).toBeLessThan(mcpSignOut.mock.invocationCallOrder[0]);
  });

  it("Cancel on the confirm keeps the server and saves nothing", async () => {
    listProjects.mockResolvedValue([PROJECT]);
    mcpSignedIn.mockResolvedValue({});
    const root = await mount();
    root.querySelector(".mcp-row-remove").click();
    await vi.waitFor(() => expect(root.querySelector(".is-confirming")).not.toBeNull());
    root.querySelector(".is-confirming .ps-btn").click();
    await vi.waitFor(() => expect(root.querySelector(".is-confirming")).toBeNull());
    expect(root.textContent).toContain("rodge");
    expect(updateProject).not.toHaveBeenCalled();
    expect(mcpSignOut).not.toHaveBeenCalled();
  });

  it("removing a stdio server clears no sign-in", async () => {
    listProjects.mockResolvedValue([{ ...PROJECT, mcp_servers: [STUDIO] }]);
    const root = await mount();
    root.querySelector(".mcp-row-remove").click();
    await vi.waitFor(() => expect(root.querySelector(".mcp-confirm-yes")).not.toBeNull());
    root.querySelector(".mcp-confirm-yes").click();
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledWith("p1", { mcp_servers: [] }));
    expect(mcpSignOut).not.toHaveBeenCalled();
  });
});

describe("Project settings > MCP servers edit", () => {
  async function openEdit(servers, signed = {}) {
    listProjects.mockResolvedValue([{ ...PROJECT, mcp_servers: servers }]);
    mcpSignedIn.mockResolvedValue(signed);
    const root = await mount();
    root.querySelector(".mcp-row-edit").click();
    await vi.waitFor(() => expect(root.querySelector(".mcp-row.is-editing")).not.toBeNull());
    return root;
  }
  const set = (root, cls, value) => {
    const el = root.querySelector(`.${cls}`);
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };

  it("opens the row's name and url in place, prefilled", async () => {
    const root = await openEdit([RODGE]);
    expect(root.querySelector(".mcp-edit-name").value).toBe("rodge");
    expect(root.querySelector(".mcp-edit-target").value).toBe(RODGE.url);
    expect(root.querySelector(".mcp-edit-hint").hidden).toBe(true);
  });

  it("opens a stdio server as its command line and saves command and args", async () => {
    const root = await openEdit([STUDIO]);
    expect(root.querySelector(".mcp-edit-target").value).toBe("cmd.exe /c %LOCALAPPDATA%\\Roblox\\mcp.bat");
    set(root, "mcp-edit-target", 'cmd.exe /c "C:\\Program Files\\x\\mcp.bat"');
    root.querySelector(".mcp-edit-save").click();
    await vi.waitFor(() =>
      expect(updateProject).toHaveBeenCalledWith("p1", {
        mcp_servers: [{ name: "Roblox_Studio", url: "", command: "cmd.exe", args: ["/c", "C:\\Program Files\\x\\mcp.bat"] }],
      }),
    );
    expect(mcpSignOut).not.toHaveBeenCalled();
  });

  it("a new url saves the entry, warns beforehand, signs the old url out and says so", async () => {
    mcpSignOut.mockResolvedValue({ signed_out: [RODGE.url] });
    const root = await openEdit([RODGE], { [RODGE.url]: true });
    set(root, "mcp-edit-target", "http://localhost:5090/mcp");
    expect(root.querySelector(".mcp-edit-hint").hidden).toBe(false);
    root.querySelector(".mcp-edit-save").click();
    await vi.waitFor(() =>
      expect(updateProject).toHaveBeenCalledWith("p1", { mcp_servers: [{ ...RODGE, url: "http://localhost:5090/mcp" }] }),
    );
    await vi.waitFor(() => expect(mcpSignOut).toHaveBeenCalledWith([RODGE.url]));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("sign in again")));
  });

  it("a rename alone keeps the sign-in", async () => {
    const root = await openEdit([RODGE], { [RODGE.url]: true });
    set(root, "mcp-edit-name", "rodge-main");
    expect(root.querySelector(".mcp-edit-hint").hidden).toBe(true);
    root.querySelector(".mcp-edit-save").click();
    await vi.waitFor(() => expect(updateProject).toHaveBeenCalledWith("p1", { mcp_servers: [{ ...RODGE, name: "rodge-main" }] }));
    expect(mcpSignOut).not.toHaveBeenCalled();
  });

  it("refuses a bad name, a bad url or a name another row has, without saving", async () => {
    const other = { name: "other", url: "http://localhost:4000/mcp", command: "", args: [] };
    const root = await openEdit([RODGE, other]);
    set(root, "mcp-edit-name", "has space");
    root.querySelector(".mcp-edit-save").click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    set(root, "mcp-edit-name", "rodge");
    set(root, "mcp-edit-target", "ftp://x/mcp");
    root.querySelector(".mcp-edit-save").click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(2));
    set(root, "mcp-edit-target", RODGE.url);
    set(root, "mcp-edit-name", "other");
    root.querySelector(".mcp-edit-save").click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(3));
    expect(updateProject).not.toHaveBeenCalled();
  });

  it("Cancel leaves the row as it was, and an unchanged Save saves nothing", async () => {
    const root = await openEdit([RODGE]);
    set(root, "mcp-edit-name", "changed");
    root.querySelector(".mcp-row-actions .ps-btn").click();
    await vi.waitFor(() => expect(root.querySelector(".is-editing")).toBeNull());
    expect(root.textContent).toContain("rodge");
    root.querySelector(".mcp-row-edit").click();
    await vi.waitFor(() => expect(root.querySelector(".is-editing")).not.toBeNull());
    root.querySelector(".mcp-edit-save").click();
    await vi.waitFor(() => expect(root.querySelector(".is-editing")).toBeNull());
    expect(updateProject).not.toHaveBeenCalled();
  });
});
