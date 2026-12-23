import { describe, expect, it, vi } from "vitest";
import { classifyMarketplaceModules, resolveMarketplaceModule } from "@/lib/commercial/module-authority";
describe("reviewed business module scope",()=>{
  it("uses general pricing only if no explicit module is mapped",()=>{
    expect(classifyMarketplaceModules([{moduleId:null,enabled:false}])).toBeNull();
    expect(classifyMarketplaceModules([{moduleId:"FOOD",enabled:true},{moduleId:"FOOD",enabled:true}])).toBe("FOOD");
  });
  it("requires separate groups rather than stacking unclear or disabled module rates",()=>{
    expect(()=>classifyMarketplaceModules([{moduleId:"FOOD",enabled:true},{moduleId:"RETAIL",enabled:true}])).toThrow("separate orders");
    expect(()=>classifyMarketplaceModules([{moduleId:"FOOD",enabled:false}])).toThrow("not currently available");
    expect(()=>classifyMarketplaceModules([{moduleId:"FOOD",enabled:true},{moduleId:null,enabled:true}])).toThrow("separate orders");
  });
  it("reads persisted offer/category evidence strictly within the selected store",async()=>{
    const findMany=vi.fn().mockResolvedValue([{product:{primaryCategory:{businessModuleId:"module-1",businessModule:{enabled:true,publicEnabled:true,archivedAt:null,kind:"MARKETPLACE"}}}}]);
    expect(await resolveMarketplaceModule(["offer-1","offer-1"],"store-1",{storeCatalogOffer:{findMany}} as never)).toBe("module-1");
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{storeId:"store-1",publicReference:{in:["offer-1"]}}}));
    findMany.mockResolvedValue([]);
    await expect(resolveMarketplaceModule(["offer-1"],"store-1",{storeCatalogOffer:{findMany}} as never)).rejects.toThrow("evidence is missing");
  });
});
