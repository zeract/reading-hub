import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ BrowserWindow: class {}, session: {}, shell: {} }));
vi.mock("../src/main/network", () => ({ configureChromiumNetwork: vi.fn(async () => undefined), chromiumFetch: vi.fn(), configureChromiumSession: vi.fn() }));
vi.mock("../src/main/secrets", () => ({ SecretStore: class {
  getConnectorSecret = vi.fn(async () => null);
  setConnectorSecret = vi.fn(async () => "fixture-account");
} }));
import { createApplicationServices } from "../src/main/app-services";
import { LocalCodexCli } from "../src/main/codex-cli";

afterEach(() => vi.restoreAllMocks());
describe("application assistant shutdown", () => {
  // d20bb16 f9b6ff7
  it.each([1, 2, 8])("keeps SQLite alive through the IPC drain after %i shutdown requests", async count => {
    let finish!: () => void;
    const close = vi.spyOn(LocalCodexCli.prototype, "close").mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const services = await createApplicationServices(":memory:");
    try {
      for (let i = 0; i < count; i++) services.beginShutdown();
      expect(close).toHaveBeenCalledTimes(1);
      let closed = false;
      const first = services.close().then(() => { closed = true; });
      await Promise.resolve();
      expect(closed).toBe(false);
      expect(services.database.listSources()).toEqual([]);
      finish(); await first;
      await services.close();
      expect(close).toHaveBeenCalledTimes(1);
      expect(() => services.database.listSources()).toThrow();
    } finally { finish?.(); await services.close(); }
  });

  it("reports an early assistant cleanup error after still closing SQLite", async () => {
    vi.spyOn(LocalCodexCli.prototype, "close").mockRejectedValue(new Error("synthetic cleanup failure"));
    const services = await createApplicationServices(":memory:");
    try {
      services.beginShutdown(); await Promise.resolve();
      await expect(services.close()).rejects.toThrow("本地服务未能完整关闭");
      expect(() => services.database.listSources()).toThrow(/not open/);
    } finally { services.database.close(); }
  });
});

it('releases source-scoped authorization failures even when the post-login source sync fails',async()=>{
 const {ZhihuFollowConnector}=await import('../src/main/zhihu-follow');let authenticated:(()=>Promise<void>)|undefined;
 vi.spyOn(ZhihuFollowConnector.prototype,'setOnAuthenticated').mockImplementation(callback=>{authenticated=callback});
 const services=await createApplicationServices(':memory:');try{
  const rearm=vi.spyOn(services.articles,'onSourceAuthenticated');vi.spyOn(services.sync,'syncSource').mockRejectedValue(new Error('temporary follow failure'));
  await expect(authenticated!()).rejects.toThrow('temporary follow failure');
  const source=services.database.listSources().find(s=>s.kind==='zhihu_follow')!;expect(rearm).toHaveBeenCalledExactlyOnceWith(source.id);
 }finally{await services.close()}
});
